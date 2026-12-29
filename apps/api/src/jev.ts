// Node-only boundary for TypeSafe's Jev (System One) model. Server-side only:
// the key never reaches the browser. Jev returns typed judgments (yes/no
// probability, choice, score, image box), never free text, so answers are
// consumed by code. Its output is interpretation: it ranks or flags evidence
// the code already holds and never becomes a source itself.
//
// Docs: https://docs.typesafe.ai/api/system-one.md, /images.md
import { fileURLToPath } from 'node:url';
import { imageSize } from 'image-size';
import type { PhotoRead } from '@renovagent/core';
import { projectEnvFiles } from './database-config.js';
import { normalizeImage } from './design-images.js';

const BASE = process.env.TYPESAFE_BASE_URL ?? 'https://api.typesafe.ai';
// Jev rejects photos whose long edge is >= 1600px with 400 Invalid image dimensions.
// Downscale oversized images before sending so starter rooms and phone photos always succeed.
const JEV_MAX_IMAGE_EDGE = 1280;

async function fitForJev(img: JevImage): Promise<JevImage> {
  try {
    const size = imageSize(img.bytes);
    if (size.width && size.height && Math.max(size.width, size.height) > JEV_MAX_IMAGE_EDGE) {
      const resized = await normalizeImage(img.bytes, JEV_MAX_IMAGE_EDGE);
      return { format: 'jpg', bytes: resized.bytes };
    }
  } catch {
    // Non-image buffers in unit tests pass through unchanged.
  }
  return img;
}

export async function configuredJevKey() {
  if (process.env.TYPESAFE_API_KEY?.trim()) return process.env.TYPESAFE_API_KEY.trim();
  const { vars } = await projectEnvFiles({}, fileURLToPath(new URL('../../../', import.meta.url)));
  return vars.TYPESAFE_API_KEY?.trim() || undefined;
}

type Question =
  | { type: 'noul'; instructions: string; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'box'; instructions: string };
export type JevAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: 'score'; score: number; confidence: number }
  | {
      type: 'box';
      box: { top: number; bottom: number; left: number; right: number } | null;
      confidence: number | null;
    };
export type JevImage = { format: 'png' | 'jpg' | 'jpeg'; bytes: Uint8Array };

export class JevError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function askJev(
  state: unknown,
  questions: Record<string, Question>,
  options: {
    images?: Record<string, JevImage>;
    key?: string;
    fetch?: typeof fetch;
    retries?: number;
    backoffMs?: number;
  } = {},
) {
  const key = options.key ?? (await configuredJevKey());
  if (!key) throw new JevError(0, 'TYPESAFE_API_KEY is not configured');
  const images = options.images ?? {};
  const entries = await Promise.all(
    Object.entries(images).map(async ([ref, img]) => {
      const fitted = await fitForJev(img);
      return [
        ref,
        {
          type: 'image',
          format: fitted.format,
          data_base64: Buffer.from(fitted.bytes).toString('base64'),
        },
      ] as const;
    }),
  );
  const body = {
    model: 'jev-latest',
    state,
    questions,
    ...(entries.length ? { assets: Object.fromEntries(entries) } : {}),
  };
  const send = () =>
    (options.fetch ?? fetch)(`${BASE}/v1/systemone`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...(Object.keys(images).length || Object.values(questions).some((q) => q.type === 'box')
          ? { 'TypeSafe-Danger-Zone-Images': 'true' }
          : {}),
      },
      body: JSON.stringify(body),
    });
  // Rate limits (429) and overload (529) are retried with backoff, as the API
  // docs advise; a bounded number of attempts so nothing retries forever.
  let res = await send();
  for (
    let attempt = 0;
    attempt < (options.retries ?? 4) && [429, 529].includes(res.status);
    attempt++
  ) {
    await new Promise((r) => setTimeout(r, (options.backoffMs ?? 1500) * 2 ** attempt));
    res = await send();
  }
  const text = await res.text();
  if (!res.ok)
    throw new JevError(
      res.status,
      `Jev ${res.status}: ${text.split(key).join('[key]').slice(0, 300)}`,
    );
  const json = JSON.parse(text) as {
    model: string;
    answers: Record<string, JevAnswer>;
    usage: { input_tokens: number };
  };
  return { model: json.model, answers: json.answers, inputTokens: json.usage?.input_tokens ?? 0 };
}

// Which candidate sections apply to this project's work? One yes/no per
// candidate in a single request (they run in parallel and cannot see each
// other). Candidates come from code (the digest and keyword shortlist); Jev
// only orders them.
export async function rankSections(
  work: { request: string; packages: string[]; facts: string[] },
  candidates: { key: string; code: string; id: string; title: string; excerpt: string }[],
  options: Parameters<typeof askJev>[2] = {},
) {
  const questions = Object.fromEntries(
    candidates.map((c, i) => [
      `s${i}`,
      {
        type: 'noul' as const,
        instructions: `Would a contractor need to check ${c.code} ${c.id} ("${c.title}") for the work described in \`project\`? The section says: "${c.excerpt}"`,
        criteria: {
          true: 'The section governs part of this planned work or a condition it creates.',
          false: 'The section concerns work, rooms or systems this project does not touch.',
        },
      },
    ]),
  );
  const { answers, model, inputTokens } = await askJev({ project: work }, questions, options);
  return {
    model,
    inputTokens,
    ranked: candidates
      .map((c, i) => ({ ...c, probability: (answers[`s${i}`] as { noul: number }).noul }))
      .sort((a, b) => b.probability - a.probability),
  };
}

// Photo checks for a room: is each item visible, and where (for pins on the
// owner's own photo). Observations, never verification: a fan in a photo does
// not show it is ducted outdoors.
export async function photoChecks(
  image: JevImage,
  items: { key: string; present: string; locate?: string }[],
  options: Parameters<typeof askJev>[2] = {},
) {
  // The image is referenced once, in the state: every mention of a reference
  // adds another copy of the image to the request (and its token bill).
  const ref = 'room-photo-7f3c2a91';
  const questions: Record<string, Question> = {};
  for (const item of items) {
    questions[`${item.key}_present`] = {
      type: 'noul',
      instructions: `Looking at the photo in \`photo\`: ${item.present}`,
    };
    if (item.locate)
      questions[`${item.key}_box`] = {
        type: 'box',
        instructions: `${item.locate} in the photo in \`photo\``,
      };
  }
  const { answers, model, inputTokens } = await askJev(
    { photo: ref, note: 'Homeowner photo of the room to be renovated.' },
    questions,
    { ...options, images: { [ref]: image } },
  );
  return {
    model,
    inputTokens,
    items: items.map((item) => ({
      key: item.key,
      probability: (answers[`${item.key}_present`] as { noul: number }).noul,
      box: item.locate ? ((answers[`${item.key}_box`] as { box: unknown })?.box ?? null) : null,
    })),
  };
}

// Order a review's code findings by how likely Jev judges each provision to
// apply to this project. Findings are only annotated and sorted; nothing is
// added, removed or re-worded, and the probability is labelled interpretation.
export async function rankReviewFindings<
  F extends {
    id: string;
    citations: { kind: string; title: string; locator: string | null; excerpt: string }[];
  },
>(
  findings: F[],
  work: { request: string; packages: string[]; facts: string[] },
  options: Parameters<typeof askJev>[2] = {},
) {
  // Each cited provision is judged on its own (up to six per finding); a
  // finding takes its most relevant citation, so a permit question citing
  // both the general rule and its exemptions is not judged by the first alone.
  const candidates = findings.flatMap((f) =>
    f.citations
      .filter((c) => c.kind === 'code-provision')
      .slice(0, 6)
      .map((c, i) => ({
        key: `${f.id}#${i}`,
        code: c.title.split(' ')[0] ?? '',
        id: c.locator?.replace(/^Section /, '') ?? '',
        title: c.title,
        excerpt: c.excerpt.slice(0, 400),
      })),
  );
  if (!candidates.length)
    return { model: null, findings: findings.map((f) => ({ ...f, relevance: null })) };
  const { model, ranked } = await rankSections(work, candidates, options);
  const p = new Map<string, number>();
  for (const r of ranked) {
    const id = r.key.slice(0, r.key.lastIndexOf('#'));
    p.set(id, Math.max(p.get(id) ?? 0, r.probability));
  }
  return {
    model,
    findings: findings
      .map((f) => ({ ...f, relevance: p.get(f.id) ?? null }))
      .sort((a, b) => (b.relevance ?? 2) - (a.relevance ?? 2)),
  };
}

// One request reads an owner's room photo: room type, floor covering, what is
// visible, signs of damage, how dated the vanity looks, and where fixtures
// are. Boxes are kept only for things Jev also judges visible, so absent
// items are never pinned. Code turns this into pins and suggestions.
const ROOM_PHOTO_REF = 'owner-room-photo-3f9a6c1e';
export async function readRoomPhoto(
  image: JevImage,
  options: Parameters<typeof askJev>[2] = {},
): Promise<PhotoRead> {
  const inPhoto = 'in the photo in `photo`';
  const seen = (what: string) => ({
    type: 'noul' as const,
    instructions: `Is ${what} visible ${inPhoto}?`,
  });
  const box = (what: string) => ({ type: 'box' as const, instructions: `${what} ${inPhoto}` });
  const { model, answers } = await askJev(
    { photo: ROOM_PHOTO_REF, note: 'Homeowner photo of a room they plan to renovate.' },
    {
      room: {
        type: 'choice',
        instructions: `What room is shown ${inPhoto}?`,
        criteria: {
          bathroom: 'Bathroom or powder room',
          kitchen: 'Kitchen',
          living: 'Living, family or dining room',
          bedroom: 'Bedroom',
          other: 'Something else',
        },
      },
      floor: {
        type: 'choice',
        instructions: `What is the existing floor covering ${inPhoto}?`,
        criteria: {
          carpet: 'Wall-to-wall carpet',
          'sheet-vinyl':
            'Sheet vinyl or linoleum: one continuous sheet, often printed with a pattern',
          tile: 'Ceramic or porcelain tiles with real grout lines',
          wood: 'Solid or engineered wood boards',
          lvp: 'Vinyl or laminate planks',
          'not-visible': 'The floor is not visible',
        },
      },
      toilet: seen('a toilet'),
      vanity: seen('a bathroom vanity or sink cabinet'),
      shower: seen('a shower or shower stall'),
      tub: seen('a bathtub'),
      fan: seen('a ceiling exhaust fan or vent grille'),
      window: seen('a window in the room itself (not only a reflection in a mirror)'),
      damage: {
        type: 'noul',
        instructions: `Are there visible water stains, peeling paint, mold or water damage on walls, ceiling or floor ${inPhoto}?`,
      },
      vanity_dated: {
        type: 'score',
        instructions: `How dated does the bathroom vanity ${inPhoto} look? If there is no vanity, choose the first level.`,
        criteria: [
          'Current style, or no vanity visible',
          'Somewhat dated but fine',
          'Clearly dated (1980s–90s style finishes and hardware)',
        ],
      },
      toilet_box: box('The toilet'),
      vanity_box: box('The vanity cabinet with its countertop'),
      shower_box: box('The shower stall or bathtub'),
      floor_box: box('The largest visible area of floor'),
      wall_box: box(
        'A plain painted wall area with nothing on it: not tile, not a shower or tub surround, not a mirror, window, door or cabinet',
      ),
      fan_box: box('The ceiling exhaust fan or vent grille'),
      window_box: box('The window'),
    },
    { ...options, images: { [ROOM_PHOTO_REF]: image } },
  );
  const p = (k: string) => (answers[k] as { noul: number } | undefined)?.noul ?? 0;
  const choice = (k: string) => answers[k] as { choice: string; confidence: number } | undefined;
  const b = (k: string) => {
    const a = answers[`${k}_box`] as Extract<JevAnswer, { type: 'box' }> | undefined;
    return a?.box ?? undefined;
  };
  const room = choice('room');
  const floor = choice('floor');
  const dated = answers.vanity_dated as Extract<JevAnswer, { type: 'score' }> | undefined;
  const visible = (k: string) => p(k) >= 0.5;
  const boxes: PhotoRead['boxes'] = {};
  for (const k of ['toilet', 'vanity', 'shower', 'fan', 'window'] as const)
    if (visible(k) || (k === 'shower' && visible('tub'))) {
      const found = b(k);
      if (found) boxes[k] = found;
    }
  if (floor?.choice !== 'not-visible' && b('floor')) boxes.floor = b('floor')!;
  if (b('wall')) boxes.wall = b('wall')!;
  return {
    model,
    room: {
      kind: (room?.choice ?? 'other') as PhotoRead['room']['kind'],
      confidence: room?.confidence ?? 0,
    },
    floor: {
      kind: (floor?.choice ?? 'not-visible') as PhotoRead['floor']['kind'],
      confidence: floor?.confidence ?? 0,
    },
    seen: {
      toilet: p('toilet'),
      vanity: p('vanity'),
      shower: p('shower'),
      tub: p('tub'),
      fan: p('fan'),
      window: p('window'),
      damage: p('damage'),
    },
    vanityDated: dated ? { score: dated.score, confidence: dated.confidence } : null,
    boxes,
  };
}

// For each candidate (a requirement paired with a catalog product that already
// passed the hard rules): does the product really meet the requirement for
// this project, and what quality level is it? Prices are left out so the
// judgment is about the product, and code weighs it against cost. Batches of
// 40 per request, at most three requests per call.
export async function judgeProducts(
  project: { request: string; design: string | null },
  candidates: Parameters<typeof judgeBatch>[1],
  options: Parameters<typeof askJev>[2] = {},
) {
  const batches = [0, 40, 80].map((n) => candidates.slice(n, n + 40)).filter((b) => b.length);
  const results = await Promise.all(batches.map((b) => judgeBatch(project, b, options)));
  return {
    model: results.find((r) => r.model)?.model ?? null,
    judged: Object.assign({}, ...results.map((r) => r.judged)) as Record<
      string,
      { fit: number; quality: number }
    >,
  };
}

async function judgeBatch(
  project: { request: string; design: string | null },
  candidates: {
    key: string;
    requirement: string;
    product: {
      name: string;
      manufacturer: string;
      category: string;
      specs: Record<string, string | number | boolean>;
      certifications: string[];
    };
  }[],
  options: Parameters<typeof askJev>[2] = {},
) {
  const list = candidates;
  if (!list.length)
    return { model: null, judged: {} as Record<string, { fit: number; quality: number }> };
  const questions: Record<string, Question> = {};
  list.forEach((_, i) => {
    questions[`fit${i}`] = {
      type: 'noul',
      instructions: `Does the product in \`candidates[${i}].product\` fully meet the requirement in \`candidates[${i}].requirement\` for the work in \`project\`? Judge the product type and specs from its name, category and specs only; colour, tint and size options chosen at purchase do not count against it.`,
      criteria: {
        true: 'Right kind of product, and its specs satisfy what the requirement asks for this job.',
        false:
          'Wrong kind of product, a spec conflicts with the requirement, or it would not suit this job.',
      },
    };
    questions[`quality${i}`] = {
      type: 'score',
      instructions: `What quality level is the product in \`candidates[${i}].product\`, judged from its specs and certifications (not price)?`,
      criteria: [
        'Basic: entry-level materials or ratings, shorter expected life',
        'Standard: solid mainstream specs a contractor would install without hesitation',
        'Premium: clearly better materials, ratings or warranty than mainstream',
      ],
    };
  });
  const { model, answers } = await askJev(
    {
      project,
      candidates: list.map((c) => ({ requirement: c.requirement, product: c.product })),
    },
    questions,
    options,
  );
  const judged: Record<string, { fit: number; quality: number }> = {};
  list.forEach((c, i) => {
    const fit = answers[`fit${i}`] as { noul: number } | undefined;
    const quality = answers[`quality${i}`] as { score: number } | undefined;
    if (fit && quality) judged[c.key] = { fit: fit.noul, quality: quality.score };
  });
  return { model, judged };
}

export type DetectedSwapSurface = {
  key: 'wall' | 'floor' | 'tile' | 'countertop' | 'fixture' | 'lighting' | 'door-window';
  label: string;
  probability: number;
  box: { top: number; bottom: number; left: number; right: number };
};

export type SwapSurfaceScan = {
  model: string;
  inputTokens: number;
  room: { kind: string; confidence: number };
  floor: { kind: string; confidence: number };
  surfaces: DetectedSwapSurface[];
};

const SWAP_SURFACE_DEFS: {
  key: DetectedSwapSurface['key'];
  label: string;
  present: string;
  locate: string;
}[] = [
  {
    key: 'wall',
    label: 'Walls',
    present: 'a painted or paintable interior wall',
    locate: 'The largest visible painted wall area (excluding windows, doors, cabinets, and tile)',
  },
  {
    key: 'floor',
    label: 'Floor',
    present: 'the room floor',
    locate: 'The largest visible area of the room floor',
  },
  {
    key: 'tile',
    label: 'Tile',
    present: 'ceramic or porcelain wall tile, shower tile, or a tiled backsplash',
    locate: 'The tiled wall, backsplash, or shower tile area',
  },
  {
    key: 'countertop',
    label: 'Countertop',
    present: 'a kitchen or bathroom countertop',
    locate: 'The primary countertop surface',
  },
  {
    key: 'fixture',
    label: 'Fixtures',
    present: 'a vanity, sink, faucet, toilet, or shower fixture',
    locate: 'The main bathroom vanity, sink, or plumbing fixture',
  },
  {
    key: 'lighting',
    label: 'Lighting',
    present: 'a ceiling light, chandelier, pendant, sconce, or recessed light',
    locate: 'The primary visible light fixture',
  },
  {
    key: 'door-window',
    label: 'Door / window',
    present: 'an interior or exterior door or window',
    locate: 'The most prominent door or window',
  },
];

// Single ultra-cheap Jev call to detect and bound swappable surfaces BEFORE
// spending a SAM 3.1 or Muse Image call.
export async function detectSwapSurfaces(
  image: JevImage,
  options: Parameters<typeof askJev>[2] = {},
): Promise<SwapSurfaceScan> {
  const ref = 'studio-surface-scan-9c4b1e20';
  const inPhoto = 'in the photo in `photo`';
  const questions: Record<string, Question> = {
    room: {
      type: 'choice',
      instructions: `What room is shown ${inPhoto}?`,
      criteria: {
        bathroom: 'Bathroom or powder room',
        kitchen: 'Kitchen',
        living: 'Living, family or dining room',
        bedroom: 'Bedroom',
        other: 'Something else',
      },
    },
    floor_kind: {
      type: 'choice',
      instructions: `What is the existing floor covering ${inPhoto}?`,
      criteria: {
        carpet: 'Wall-to-wall carpet',
        tile: 'Ceramic or porcelain tile',
        wood: 'Solid or engineered wood',
        lvp: 'Vinyl or laminate plank',
        'not-visible': 'The floor is not visible',
      },
    },
  };
  for (const def of SWAP_SURFACE_DEFS) {
    questions[`${def.key}_seen`] = {
      type: 'noul',
      instructions: `Is ${def.present} clearly visible ${inPhoto}?`,
    };
    questions[`${def.key}_box`] = {
      type: 'box',
      instructions: `${def.locate} ${inPhoto}`,
    };
  }
  const { model, answers, inputTokens } = await askJev(
    { photo: ref, note: 'Interior room photo for material swap annotation.' },
    questions,
    { ...options, images: { [ref]: image } },
  );
  const room = answers.room as { choice: string; confidence: number } | undefined;
  const floor = answers.floor_kind as { choice: string; confidence: number } | undefined;
  const surfaces: DetectedSwapSurface[] = [];
  for (const def of SWAP_SURFACE_DEFS) {
    const prob = (answers[`${def.key}_seen`] as { noul: number } | undefined)?.noul ?? 0;
    const box = (answers[`${def.key}_box`] as Extract<JevAnswer, { type: 'box' }> | undefined)?.box;
    if (!box) continue;
    const area = Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
    const minArea = def.key === 'fixture' || def.key === 'lighting' ? 0.004 : 0.015;
    if (prob >= 0.65 && area >= minArea) {
      surfaces.push({ key: def.key, label: def.label, probability: prob, box });
    }
  }
  return {
    model,
    inputTokens,
    room: { kind: room?.choice ?? 'other', confidence: room?.confidence ?? 0 },
    floor: { kind: floor?.choice ?? 'not-visible', confidence: floor?.confidence ?? 0 },
    surfaces,
  };
}
