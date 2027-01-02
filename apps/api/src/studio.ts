import { z } from 'zod';
import {
  DomainError,
  studioAssetIds,
  studioIdeasSchema,
  studioPlacementSchema,
} from '@renovagent/contracts';
import { readFile } from 'node:fs/promises';
import type { Collection, Db } from 'mongodb';
import { detectSwapSurfaces, judgeProducts, type SwapSurfaceScan } from './jev.js';
import {
  buildQuoteLineItem,
  estimateRoomScaleFromSurfaces,
  resolveTargetSlots,
  scoreCatalogCandidate,
  SLOT_LABELS,
  summarizeRoomQuote,
  type CatalogSwapCandidate,
  type SwapSlot,
} from './room-scale.js';
import {
  auditContractorBid,
  buildThreeTierPackages,
  computeTrimmedCatalogRange,
  isConsumerFinishCandidate,
  type ParsedBidLine,
} from './quote-engine.js';
import {
  FLOOR_STYLES,
  floorStyle,
  namedPaint,
  nearestPaint,
  type FloorStyle,
  type PaintColor,
  studioAsset,
} from '@renovagent/core';
import {
  imageMediaType,
  museEditImage,
  museModelAvailability,
  museJson,
  samSegmentText,
} from '../../../scripts/muse-provider.js';
import { fitImage, normalizeImage, sha256Of, type DesignImageStore } from './design-images.js';
import { parseSegmentation, type PhotoSegmentation } from './segmentation.js';

// The paint-and-floor studio for an owner's own photos. Photos are kept in
// the owner-scoped image store by hash; SAM 3.1 outlines the walls, Muse
// Image lays one of a fixed set of floors (the server owns the prompts), and
// Muse Spark reads which room each photo shows and what a floor plan says.
// Every model call counts against the caller's per-owner limits.

// A floor style laid in a room photo: the style's swatch goes in as Muse
// Image's second image, so the floor shown is the style chosen, not the
// model's idea of the words. The server owns both the prompt and the swatch.
export const floorPrompt = (style: FloorStyle) =>
  `Edit the first image, a photo of a room. Replace only the floor covering of this room with the flooring shown in the second image, ${style.description}: the same tone, board width and straight lay, in the room's perspective, meeting the existing baseboards. Remove the existing room carpet or floor covering only. Keep everything else exactly as it is: the same camera, framing and perspective, walls and wall color, ceiling, windows, doors, closets, radiators, stairs, furniture and lighting. Photorealistic.`;
const STYLE_IDS = FLOOR_STYLES.map((f) => f.id) as [string, ...string[]];

export const roomIdeasSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['observations', 'directions'],
  properties: {
    observations: { type: 'array', items: { type: 'string' } },
    directions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'description', 'why', 'brief', 'palette', 'assets'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          why: { type: 'string' },
          brief: { type: 'string' },
          palette: { type: 'array', items: { type: 'string' } },
          assets: { type: 'array', items: { type: 'string', enum: [...studioAssetIds] } },
        },
      },
    },
  },
} as const;
export const roomIdeasPrompt = (brief: string, keep: string) =>
  `You are a thoughtful interior designer looking at the owner's actual room photo. Suggest exactly three distinct, achievable design directions in the form "you know what would look good here". Ground each why in visible room features. Observations are tentative visual readings, never measurements. Do not invent unseen furniture, room dimensions, prices, stock, structural feasibility or verified fit. Keep the architecture, openings, stairs and camera. Work with the existing floor unless the owner asks otherwise. Respect these owner instructions: brief=${JSON.stringify(brief)}; keep unchanged=${JSON.stringify(keep)}. Offer different palettes and furniture/decor approaches, not three synonyms. Each direction needs a short title (60 chars max), description (180 max), why (240 max), an actionable editable image-design brief (1000 max) which states what to add/change and preserve, 3–5 hex palette colors, and 1–6 matching library asset IDs from ${studioAssetIds.join(', ')}. IDs unique. Return at most four concise observations. No purchasing or construction approval.`;
const swatches = new Map<string, Promise<Uint8Array>>();
export const floorSwatch = (id: string) => {
  let found = swatches.get(id);
  if (!found) {
    found = readFile(new URL(`../../../public/finishes/${id}.jpg`, import.meta.url)).then(
      (b) => new Uint8Array(b),
    );
    swatches.set(id, found);
  }
  return found;
};
// Lays the style in the photo and fits Muse's answer back to the photo's frame.
export async function layFloor(
  repaint: typeof museEditImage,
  photo: { bytes: Uint8Array; width: number; height: number },
  style: FloorStyle,
) {
  const swatch = await floorSwatch(style.id);
  const edit = await repaint({
    image: { bytes: photo.bytes, mediaType: imageMediaType(photo.bytes) },
    references: [{ bytes: swatch, mediaType: imageMediaType(swatch) }],
    prompt: floorPrompt(style),
  });
  return { ...(await fitImage(edit.bytes, photo.width, photo.height)), model: edit.model };
}

const ROOM_KINDS = [
  'living room',
  'dining room',
  'kitchen',
  'bedroom',
  'bathroom',
  'hallway',
  'basement',
  'office',
  'exterior',
  'other',
] as const;
const FLOORS = ['carpet', 'vinyl plank', 'hardwood', 'tile', 'concrete', 'other'] as const;

export const readSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['photos', 'plans'],
  properties: {
    photos: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'kind', 'title', 'floor', 'approxWidthFt', 'approxLengthFt'],
        properties: {
          index: { type: 'integer' },
          kind: { type: 'string', enum: [...ROOM_KINDS] },
          title: { type: 'string' },
          floor: { type: 'string', enum: [...FLOORS] },
          approxWidthFt: { type: 'number' },
          approxLengthFt: { type: 'number' },
        },
      },
    },
    plans: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'widthFt', 'lengthFt'],
        properties: {
          name: { type: 'string' },
          widthFt: { type: 'number' },
          lengthFt: { type: 'number' },
        },
      },
    },
  },
} as const;

const readResult = z.object({
  photos: z.array(
    z.object({
      index: z.number().int(),
      kind: z.enum(ROOM_KINDS),
      title: z.string().max(60),
      floor: z.enum(FLOORS),
      approxWidthFt: z.number(),
      approxLengthFt: z.number(),
    }),
  ),
  plans: z.array(z.object({ name: z.string().max(60), widthFt: z.number(), lengthFt: z.number() })),
});
export type StudioRead = z.infer<typeof readResult>;

// Ceiling height by eye: a standard interior door (about 80 in, 6'8") is the
// ruler. Close enough to size paint, never a measurement; shown as an
// estimate and the owner can type the real height over it.
export const ceilingSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['estimateFt', 'basis'],
  properties: {
    estimateFt: { type: 'number' },
    basis: { type: 'string', enum: ['door', 'other cue', 'none'] },
  },
} as const;
export const ceilingPrompt = (photos: number) =>
  `These ${photos} photo(s) show rooms in one home. Estimate the typical ceiling height in feet. Use a standard interior door as the scale: its opening is about 80 inches (6 ft 8 in) tall, so compare the door's height with the wall from floor to ceiling. Round to the nearest half foot. Give basis "door" if you used a door, "other cue" if you used something else of known size, and "none" if nothing in the photos gives a scale.`;
export type CeilingEstimate = { ft: number; basis: 'door' | 'other cue' | 'none' };
const ceilingResult = z.object({
  estimateFt: z.number(),
  basis: z.enum(['door', 'other cue', 'none']),
});
// Without a usable cue, the owner's rule of thumb: about 8 ft.
export function ceilingFrom(raw: unknown): CeilingEstimate {
  const parsed = ceilingResult.safeParse(raw);
  if (!parsed.success || parsed.data.basis === 'none') return { ft: 8, basis: 'none' };
  const ft = Math.round(parsed.data.estimateFt * 2) / 2;
  return ft >= 7 && ft <= 14 ? { ft, basis: parsed.data.basis } : { ft: 8, basis: 'none' };
}
export const ceilingNote = (c: CeilingEstimate) =>
  c.basis === 'door'
    ? 'Ceiling estimated from the door height in the photos'
    : c.basis === 'other cue'
      ? 'Ceiling estimated from the photos'
      : 'Ceiling assumed at about 8 ft; nothing in the photos gives a scale';

// A room's size by eye: rounded to the half foot, and only when both sides
// are plausible for a room. Shown as an estimate the owner can correct.
export function roomSizeEstimate(widthFt: number, lengthFt: number) {
  const half = (v: number) => Math.round(v * 2) / 2;
  const [x, y] = [half(widthFt), half(lengthFt)];
  return x >= 5 && x <= 40 && y >= 5 && y <= 40 ? { xFt: x, yFt: y } : null;
}

export const readPrompt = (photos: number, plans: number) =>
  `You are helping a homeowner plan paint and flooring. The first ${photos} image(s) are photos of rooms, numbered 0 to ${photos - 1} in order.${plans ? ` The last ${plans} image(s) are floor plans.` : ''}
For each room photo, give its index, the kind of room, a short title a homeowner would use (for example "Living room", "Front bedroom", "Kitchen"), and what the floor is now covered with. If two photos show the same kind of room, make the titles distinct. List each photo once. Also estimate the room's floor size by eye as approxWidthFt and approxLengthFt, using things of known size as the scale (an interior door is about 3 ft wide and 6 ft 8 in tall; a queen bed is 5 ft by 6 ft 8 in; kitchen counters are 2 ft deep); 0 for both if the photo shows too little of the room to tell.
${plans ? 'From the floor plans, list every room whose dimensions are printed on the plan, with its printed name, and its two dimensions converted to decimal feet (13\' 1" is 13.083) as widthFt (the first printed number) and lengthFt (the second). Only use numbers printed on the plan; never estimate one.' : 'There are no floor plans; return an empty plans list.'}`;

// "Imagine your room": the owner's own words become the studio's choices —
// a wall colour snapped to a real loaded paint, one of the fixed floors —
// and whatever else they asked for, kept as ideas that are not priced.
export const imagineSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['walls', 'colorName', 'hex', 'sheen', 'floor', 'material', 'extras'],
  properties: {
    walls: { type: 'boolean' },
    colorName: { type: 'string' },
    hex: { type: 'string' },
    sheen: { type: 'string', enum: ['', 'matte', 'eggshell', 'satin'] },
    floor: { type: 'string', enum: ['keep', 'other', ...FLOOR_STYLES.map((f) => f.id)] },
    material: { type: 'string', enum: ['', 'vinyl', 'hardwood'] },
    extras: { type: 'array', items: { type: 'string' } },
  },
} as const;
export const imaginePrompt = (text: string, room: string, brands: string[]) =>
  `A homeowner describes how they imagine their ${room || 'room'}: ${JSON.stringify(text)}
Turn it into choices. walls: true if they want the walls a new colour. colorName: the paint colour they named; if they only describe a colour, the name of a well-known ${brands.length ? brands.join(' or ') : 'paint brand'} colour that matches it (for example "Naval" for navy); "" if walls is false. hex: the wall colour as #rrggbb, the way a real paint chip of it looks (paint colours are muted; never a pure screen colour such as #000080 for navy); "" if walls is false. sheen: the paint finish only if they name one (matte, eggshell or satin), otherwise "". floor: the wood floor style closest to what they describe, one of ${FLOOR_STYLES.map((f) => `"${f.id}" (${f.description})`).join(', ')}; "keep" if they do not ask for a new floor; "other" for any floor that is not wood-look planks (tile, carpet, concrete). material: "vinyl" if they say vinyl, LVP, laminate or wood-look, "hardwood" if they say real, solid or engineered wood, otherwise "". extras: everything else they ask for, each as a short noun phrase (for example "built-in bookshelf", "tile floor" when floor is "other"); at most four; [] if nothing else.`;
const imagineResult = z.object({
  walls: z.boolean(),
  colorName: z.string().max(60),
  hex: z.string().max(9),
  sheen: z.enum(['', 'matte', 'eggshell', 'satin']),
  floor: z.enum(['keep', 'other', ...STYLE_IDS]),
  material: z.enum(['', 'vinyl', 'hardwood']),
  extras: z.array(z.string().max(80)).max(8),
});
export type Imagined = {
  color: { name: string; code: string; hex: string; brand: string } | null;
  // The described colour when no paint is loaded to snap it to.
  hex: string | null;
  sheen: 'matte' | 'eggshell' | 'satin' | null;
  // A floor style, and its material only when they said which.
  floorStyle: string | null;
  material: 'lvp' | 'hardwood' | null;
  extras: string[];
};
export function imagined(raw: unknown, paint: PaintColor[]): Imagined {
  const r = imagineResult.parse(raw);
  const hex = r.walls && /^#[0-9a-f]{6}$/i.test(r.hex) ? r.hex.toLowerCase() : null;
  const found = r.walls
    ? (namedPaint(r.colorName, paint) ?? (hex ? nearestPaint(hex, paint) : null))
    : null;
  const extras = r.extras
    .map((e) => e.trim())
    .filter(Boolean)
    .slice(0, 4);
  return {
    color: found
      ? {
          name: found.name,
          code: found.code ?? '',
          hex: found.hex.toLowerCase(),
          brand: found.brand,
        }
      : null,
    hex: found ? null : hex,
    sheen: r.walls && r.sheen ? r.sheen : null,
    floorStyle: r.floor === 'keep' || r.floor === 'other' ? null : r.floor,
    material: r.material === 'vinyl' ? 'lvp' : r.material === 'hardwood' ? 'hardwood' : null,
    extras,
  };
}

// An inspiration photo: Muse Spark names the finishes and furnishings that
// make its look, and SAM 3.1 outlines each one. The colour of each is read
// from those outlines in the browser; nothing here is a product or a price.
const INSPO_KINDS = [
  'walls',
  'floor',
  'bedding',
  'textile',
  'furniture',
  'lighting',
  'decor',
] as const;
export const inspoSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['phrase', 'name', 'kind'],
        properties: {
          phrase: { type: 'string' },
          name: { type: 'string' },
          kind: { type: 'string', enum: [...INSPO_KINDS] },
        },
      },
    },
  },
} as const;
export const inspoPrompt = `This is an inspiration photo of a room someone likes. List the finishes and furnishings that most define its look, at most six, the largest first, and include the walls whenever they show.
For each item: phrase: one or two plain words naming the object as it appears, for an image segmenter (for example "wall", "bed", "rug", "curtains", "pillow", "ottoman", "chandelier", "sofa"); never a colour or material in the phrase. name: a short shopping description of that item, its colour, material and style, at most eight words (for example "cream wool rug with thin black stripes", "rust velvet square pillow"). kind: one of ${INSPO_KINDS.join(', ')}.`;
const inspoResult = z.object({
  items: z
    .array(
      z.object({
        phrase: z.string(),
        name: z.string(),
        kind: z.enum(INSPO_KINDS),
      }),
    )
    .max(12),
});
export function inspoItems(raw: unknown) {
  const seen = new Set<string>();
  return inspoResult
    .parse(raw)
    .items.map((i) => ({
      phrase: i.phrase.trim().toLowerCase().slice(0, 30),
      name: i.name.trim().slice(0, 80),
      kind: i.kind,
    }))
    .filter((i) => /^[a-z][a-z -]{1,29}$/.test(i.phrase) && i.name.length >= 2)
    .filter((i) => !seen.has(i.phrase) && seen.add(i.phrase))
    .slice(0, 6);
}
// Item names from someone else's room ("rust velvet ottoman pair") rarely exist in
// the owner's room, and Muse Image then changes nothing. Muse Spark first maps the
// borrowed look onto what the owner's photo actually shows.
export const restyleMapSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['changes'],
  properties: {
    changes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'becomes'],
        properties: { target: { type: 'string' }, becomes: { type: 'string' } },
      },
    },
  },
} as const;
type Paint = { name: string; code: string; hex: string };
type Styling = {
  mode?: 'refresh' | 'furnish';
  keep?: string;
  preserveFloor?: boolean;
  brief?: string;
  hasReference?: boolean;
};
const stylingRules = ({ mode = 'refresh', keep = '', preserveFloor = false }: Styling) =>
  `${mode === 'furnish' ? 'Furniture and lighting may be replaced, and selected furniture or decor may be added where there is visible space. Keep doors, windows, stairs and circulation clear. Do not change the architecture or camera. Do not claim that sizes, fit or electrical installation have been verified.' : 'Only change surfaces and objects clearly visible in the first photo, and map the borrowed look onto them: bedding, pillows, throws, rugs, curtains, lampshades, upholstery, wall paint. A rug, throw or pillows may be added; never add, remove or move furniture. Skip a borrowed item when the first photo has nothing it can apply to.'}${preserveFloor ? ' Keep the first photo’s flooring unchanged; only selected rugs may overlay it.' : ''}${keep ? ` The owner requires these existing items to remain unchanged and in place: ${JSON.stringify(keep)}. This takes priority over the inspiration selections.` : ''}`;
const paintName = (paint: Paint) =>
  `${JSON.stringify(`${paint.name} ${paint.code}`.trim())} (${paint.hex.toLowerCase()})`;
export const restyleMapPrompt = (items: string[], paint?: Paint, styling: Styling = {}) =>
  `The first photo is someone's own room. ${styling.hasReference === false ? 'There is no reference photo. Design from the owner’s brief and the actual room.' : 'The second photo is a room they like.'} They want these design elements: ${items
    .map((i) => JSON.stringify(i))
    .join(
      ', ',
    )}.${styling.brief ? ` Owner’s design brief: ${JSON.stringify(styling.brief)}.` : ''}${paint ? ` They chose the wall paint ${paintName(paint)}.` : ''}
List the changes to make to the FIRST photo, at most six, the largest first. ${stylingRules(styling)}${paint ? ' Include the walls, becoming the chosen paint.' : ''}
target: the thing or available space as it appears in the first photo, at most six words (for example "plaid duvet", "open floor by left wall", "white walls", "jute rug"). becomes: one specific proposed object or finish per entry, at most twelve words. Give a coffee table and a rug separate entries so the owner can budget each. A protected item not visible in the photo must not be invented or claimed to be verified.`;
const restyleMapResult = z.object({
  changes: z.array(z.object({ target: z.string(), becomes: z.string() })).max(12),
});
export function restyleChanges(raw: unknown) {
  return restyleMapResult
    .parse(raw)
    .changes.map((c) => ({
      target: c.target.trim().slice(0, 60),
      becomes: c.becomes.trim().slice(0, 120),
    }))
    .filter((c) => c.target.length >= 2 && c.becomes.length >= 2)
    .slice(0, 6);
}
// The owner's room keeps its frame and objects; only the mapped finishes change.
export const restylePrompt = (
  changes: { target: string; becomes: string }[],
  paint?: Paint,
  styling: Styling = {},
) =>
  `Edit the first photo. Keep it exactly as framed: the same camera, room shape, windows, doors${styling.mode === 'furnish' ? ' and stairs' : ', furniture, plants and every object in its place'}. ${stylingRules(styling)} Make only these changes, ${styling.hasReference === false ? 'following the owner’s brief' : 'taking colour and texture from the second photo'}: ${changes
    .map((c) => `the ${c.target} becomes ${c.becomes}`)
    .join(
      '; ',
    )}.${paint ? ` Paint the walls ${paintName(paint)}, matte to eggshell.` : ''} Leave everything else exactly as it is. Natural daylight. Photorealistic.`;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const requests = {
  photo: z
    .object({
      data: z
        .string()
        .min(1)
        .max(30 * 1024 * 1024)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
      name: z.string().max(300).default('photo'),
      // A listing example's photo, sent so it can be restyled, is not the owner's.
      origin: z.enum(['owner', 'listing-example']).default('owner'),
    })
    .strict(),
  walls: z.object({ sha256: sha }).strict(),
  surfaces: z.object({ sha256: sha }).strict(),
  floor: z.object({ sha256: sha, style: z.enum(STYLE_IDS) }).strict(),
  imagine: z
    .object({ text: z.string().trim().min(3).max(300), room: z.string().max(60).default('') })
    .strict(),
  read: z
    .object({ photos: z.array(sha).min(1).max(12), plans: z.array(sha).max(2).default([]) })
    .strict(),
  inspo: z.object({ sha256: sha }).strict(),
  ideas: z
    .object({
      sha256: sha,
      brief: z.string().trim().max(1000).default(''),
      keep: z.string().trim().max(300).default(''),
    })
    .strict(),
  modelRender: z
    .object({
      image: z.string().min(1).max(8_000_000),
      wall: z.string().trim().min(1).max(80),
      floor: z.string().trim().min(1).max(80),
      placements: z.array(studioPlacementSchema).max(60),
      style: z.string().trim().max(300).default(''),
    })
    .strict(),
  tierShowdown: z
    .object({
      sha256: sha,
      prompt: z.string().trim().min(3).max(400),
      roomWidthFt: z.number().min(3).max(60).optional(),
      roomLengthFt: z.number().min(3).max(60).optional(),
      renderPreviews: z.boolean().default(true),
    })
    .strict(),
  auditQuote: z
    .object({
      bidText: z.string().trim().max(12000).default(''),
      bidImageSha256: sha.optional(),
      roomKind: z.string().trim().max(60).default('room'),
      floorSqFt: z.number().min(10).max(3000).default(120),
      studioBudget: z
        .object({
          materialsUsd: z.number().min(0).max(1_000_000),
          laborLowUsd: z.number().min(0).max(1_000_000).optional(),
          laborHighUsd: z.number().min(0).max(1_000_000).optional(),
          activeTierLabel: z.string().trim().max(80).nullable().optional(),
          itemCount: z.number().int().min(0).max(200).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  quickQuote: z
    .object({
      sha256: sha,
      prompt: z.string().trim().min(3).max(400),
      slots: z
        .array(z.enum(['floor', 'tile', 'countertop', 'fixture', 'lighting', 'door-window']))
        .max(6)
        .optional(),
      roomWidthFt: z.number().min(3).max(60).optional(),
      roomLengthFt: z.number().min(3).max(60).optional(),
      renderPreview: z.boolean().default(false),
    })
    .strict(),
  materialPhotoReview: z
    .object({
      materialId: z.string().trim().min(1).max(120),
      sku: z.string().trim().max(120).default(''),
      title: z.string().trim().min(1).max(240),
      supplier: z.string().trim().max(120).default(''),
      slot: z.string().trim().max(40).default(''),
      sourceUrl: z.string().trim().max(600).default(''),
      status: z.enum(['pending_review', 'approved', 'dismissed']).default('pending_review'),
      reviewedImageUrl: z.string().trim().max(600).optional(),
      reviewedSha256: sha.optional(),
    })
    .strict(),
  restyle: z
    .object({
      sha256: sha,
      inspo: sha.optional(),
      items: z.array(z.string().trim().min(2).max(240)).max(12).default([]),
      brief: z.string().trim().max(1000).default(''),
      mode: z.enum(['refresh', 'furnish']).default('refresh'),
      keep: z.string().trim().max(300).default(''),
      preserveFloor: z.boolean().default(false),
      materialSwap: z
        .object({
          id: z.string().trim().min(1).max(120),
          variantId: z.string().trim().max(120).nullable().optional(),
          sku: z.string().trim().max(120).optional(),
          title: z.string().trim().min(1).max(240),
          supplier: z.string().trim().max(120).default(''),
          slot: z.string().trim().max(40).default(''),
          sourceUrl: z.string().trim().max(600).optional(),
          imageUrl: z.string().trim().max(600).optional(),
          referenceAssetId: z.string().trim().max(160).optional(),
          referenceAssetRole: z.enum(['swatch', 'product_photo']).optional(),
        })
        .strict()
        .optional(),
      paint: z
        .object({
          name: z.string().trim().max(60),
          code: z.string().trim().max(20),
          hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        })
        .strict()
        .optional(),
    })
    .strict(),
};

export type StudioProviders = {
  segment: typeof samSegmentText;
  repaint: typeof museEditImage;
  read: typeof museJson;
  models?: typeof museModelAvailability;
  surfaces?: typeof detectSwapSurfaces;
};
export const studioProviders: StudioProviders = {
  segment: samSegmentText,
  repaint: museEditImage,
  read: museJson,
  models: museModelAvailability,
  surfaces: detectSwapSurfaces,
};

type StudioCacheDoc = { _id: string; value: unknown; updatedAt: string };

export type MaterialPhotoReviewDoc = {
  _id: string;
  ownerId: string;
  materialId: string;
  sku: string;
  title: string;
  supplier: string;
  slot: string;
  sourceUrl: string;
  attemptedImageUrl: string;
  reason: 'missing_photo' | 'fetch_failed' | 'manual';
  status: 'pending_review' | 'approved' | 'dismissed';
  capturedRenderSha256?: string;
  reviewedImageUrl?: string;
  reviewedSha256?: string;
  requestedCount: number;
  firstRequestedAt: string;
  lastRequestedAt: string;
};

const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?|.*\.(local|internal))$/i;

async function fetchSafeSwatchImage(
  rawUrl: string,
): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || PRIVATE_HOST_RE.test(parsed.hostname)) return null;
    const res = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'image/*' },
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!ct.startsWith('image/')) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (!buf.byteLength || buf.byteLength > 8 * 1024 * 1024) return null;
    return { bytes: buf, mediaType: imageMediaType(buf) };
  } catch {
    return null;
  }
}

export function studioRoutes(deps: {
  images: DesignImageStore;
  providers: StudioProviders;
  // Throw when the owner is over the limit for that kind of model call.
  spend: (ownerId: string, kind: 'segment' | 'repaint' | 'read') => void;
  // The loaded brand paint colours, when the catalog is available.
  paint?: () => Promise<PaintColor[]>;
  // Optional MongoDB database for persistent analysis caching across sleeps/restarts.
  db?: Db;
  // Optional injectable live-catalog fetcher (defaults to RENOVAGENT_MATERIALS_URL).
  fetchMaterials?: (slot: SwapSlot, limit: number) => Promise<CatalogSwapCandidate[]>;
}) {
  const fetchConsumerSwaps = async (
    slot: SwapSlot,
    limit: number,
  ): Promise<{ items: CatalogSwapCandidate[]; ok: boolean }> => {
    try {
      let rawItems: CatalogSwapCandidate[];
      if (deps.fetchMaterials) {
        rawItems = await deps.fetchMaterials(slot, limit);
      } else {
        const materialsBase = (
          process.env.RENOVAGENT_MATERIALS_URL?.trim() || 'https://renovagent.app'
        ).replace(/\/+$/, '');
        const res = await fetch(
          `${materialsBase}/api/materials/swaps?slot=${encodeURIComponent(slot)}&limit=${limit}`,
          { signal: AbortSignal.timeout(8000) },
        );
        if (!res.ok) return { items: [], ok: false };
        const data = (await res.json()) as { swaps?: CatalogSwapCandidate[] };
        rawItems = Array.isArray(data.swaps) ? data.swaps : [];
      }
      return { items: rawItems.filter(isConsumerFinishCandidate), ok: true };
    } catch {
      return { items: [], ok: false };
    }
  };
  let paintList: Promise<PaintColor[]> | null = null;
  const paint = () => {
    // Kept once loaded; an empty or failed load is retried (seed:paint may run later).
    paintList ??= (deps.paint?.() ?? Promise.resolve([])).then(
      (list) => {
        if (!list.length) paintList = null;
        return list;
      },
      () => {
        paintList = null;
        return [];
      },
    );
    return paintList;
  };
  const wallCache = new Map<string, PhotoSegmentation & { model: string; runId: string }>();
  const inspoCache = new Map<string, unknown>();
  const surfaceCache = new Map<string, SwapSurfaceScan>();
  const restyleCache = new Map<string, Record<string, unknown>>();
  const cacheCol: Collection<StudioCacheDoc> | null = deps.db
    ? deps.db.collection<StudioCacheDoc>('studio_analysis_cache')
    : null;
  const reviewCol: Collection<MaterialPhotoReviewDoc> | null = deps.db
    ? deps.db.collection<MaterialPhotoReviewDoc>('material_photo_review')
    : null;
  const reviewMem = new Map<string, MaterialPhotoReviewDoc>();
  const savePhotoReview = async (
    ownerId: string,
    entry: {
      materialId: string;
      sku?: string;
      title: string;
      supplier?: string;
      slot?: string;
      sourceUrl?: string;
      attemptedImageUrl?: string;
      reason: 'missing_photo' | 'fetch_failed' | 'manual';
      status?: 'pending_review' | 'approved' | 'dismissed';
      capturedRenderSha256?: string;
      reviewedImageUrl?: string;
      reviewedSha256?: string;
    },
  ): Promise<MaterialPhotoReviewDoc> => {
    const key = `${ownerId}\n${entry.materialId}`;
    const now = new Date().toISOString();
    const existing =
      reviewMem.get(key) ?? (reviewCol ? await reviewCol.findOne({ _id: key }).catch(() => null) : null);
    const doc: MaterialPhotoReviewDoc = {
      _id: key,
      ownerId,
      materialId: entry.materialId,
      sku: entry.sku ?? existing?.sku ?? '',
      title: entry.title || existing?.title || '',
      supplier: entry.supplier ?? existing?.supplier ?? '',
      slot: entry.slot ?? existing?.slot ?? '',
      sourceUrl: entry.sourceUrl ?? existing?.sourceUrl ?? '',
      attemptedImageUrl: entry.attemptedImageUrl ?? existing?.attemptedImageUrl ?? '',
      reason: entry.reason,
      status: entry.status ?? existing?.status ?? 'pending_review',
      ...(entry.capturedRenderSha256 || existing?.capturedRenderSha256
        ? { capturedRenderSha256: entry.capturedRenderSha256 ?? existing?.capturedRenderSha256 }
        : {}),
      ...(entry.reviewedImageUrl || existing?.reviewedImageUrl
        ? { reviewedImageUrl: entry.reviewedImageUrl ?? existing?.reviewedImageUrl }
        : {}),
      ...(entry.reviewedSha256 || existing?.reviewedSha256
        ? { reviewedSha256: entry.reviewedSha256 ?? existing?.reviewedSha256 }
        : {}),
      requestedCount: (existing?.requestedCount ?? 0) + 1,
      firstRequestedAt: existing?.firstRequestedAt ?? now,
      lastRequestedAt: now,
    };
    reviewMem.set(key, doc);
    if (reviewCol) {
      try {
        const { _id: _omit, ...body } = doc;
        await reviewCol.replaceOne({ _id: key }, body as MaterialPhotoReviewDoc, { upsert: true });
      } catch {
        // Review queue persistence is best-effort.
      }
    }
    return doc;
  };
  const listPhotoReviews = async (ownerId: string): Promise<MaterialPhotoReviewDoc[]> => {
    if (reviewCol) {
      try {
        return await reviewCol
          .find({ ownerId })
          .sort({ lastRequestedAt: -1 })
          .limit(100)
          .toArray();
      } catch {
        // Fall back to in-memory map.
      }
    }
    return [...reviewMem.values()]
      .filter((d) => d.ownerId === ownerId)
      .sort((a, b) => b.lastRequestedAt.localeCompare(a.lastRequestedAt))
      .slice(0, 100);
  };
  const readCache = async <T>(
    mem: Map<string, T>,
    kind: string,
    key: string,
  ): Promise<T | null> => {
    const hit = mem.get(key);
    if (hit) return hit;
    if (!cacheCol) return null;
    try {
      const doc = await cacheCol.findOne({ _id: `${kind}\n${key}` });
      if (doc?.value) {
        mem.set(key, doc.value as T);
        return doc.value as T;
      }
    } catch {
      // Cache reads are best-effort.
    }
    return null;
  };
  const writeCache = async <T>(
    mem: Map<string, T>,
    kind: string,
    key: string,
    value: T,
    max: number,
  ) => {
    mem.set(key, value);
    if (mem.size > max) mem.delete(mem.keys().next().value!);
    if (!cacheCol) return;
    try {
      await cacheCol.replaceOne(
        { _id: `${kind}\n${key}` },
        { value, updatedAt: new Date().toISOString() },
        { upsert: true },
      );
    } catch {
      // Cache writes are best-effort.
    }
  };
  const stored = async (ownerId: string, sha256: string) => {
    const found = await deps.images.get(ownerId, sha256);
    if (!found) throw new DomainError('NOT_FOUND', 'Photo not found in this workspace');
    return found;
  };
  const handle = async (path: string, ownerId: string, raw: unknown): Promise<unknown> => {
    if (path === '/studio/provider-status') {
      z.object({}).strict().parse(raw);
      deps.spend(ownerId, 'read');
      if (!deps.providers.models)
        throw new DomainError(
          'VALIDATION',
          'Provider diagnostics are unavailable in this environment',
        );
      return deps.providers.models();
    }
    if (path === '/studio/ideas') {
      const input = requests.ideas.parse(raw);
      const photo = await stored(ownerId, input.sha256);
      deps.spend(ownerId, 'read');
      const answer = await deps.providers.read({
        schema: roomIdeasSchema,
        images: [{ bytes: photo.bytes, mediaType: imageMediaType(photo.bytes) }],
        prompt: roomIdeasPrompt(input.brief, input.keep),
      });
      return studioIdeasSchema.parse(answer.result);
    }
    if (path === '/studio/model-render') {
      const input = requests.modelRender.parse(raw);
      const image = await normalizeImage(new Uint8Array(Buffer.from(input.image, 'base64')));
      deps.spend(ownerId, 'repaint');
      const objects = input.placements
        .map((p) => `${studioAsset(p.assetId).name}, color ${p.color}`)
        .join('; ');
      const result = await deps.providers.repaint({
        image: { bytes: image.bytes, mediaType: imageMediaType(image.bytes) },
        prompt: `Turn this 3D layout view into a photorealistic interior concept of the same furnished room. Keep the same camera, room shape, wall positions, ceiling height, openings, and every furniture object's location, orientation, silhouette and relative size. The illustrative furniture in the input is: ${objects || 'none; keep the room empty'}. Walls: ${JSON.stringify(input.wall)}. Floor: ${JSON.stringify(input.floor)}. Improve materials, soft daylight, fabric, wood grain and realistic shadows. Rendering style preference: ${JSON.stringify(input.style || 'Keep the proposed materials and colors')}. Apply style through materials, lighting and finish detail while preserving furniture shapes, sizes and placement. Do not add or remove furniture, windows, doors or architectural features. This is an unverified concept layout, not measured furniture or verified products.`,
      });
      const normalized = await normalizeImage(result.bytes);
      const record = await deps.images.put(ownerId, normalized);
      return {
        sha256: record.sha256,
        model: result.model,
        note: 'Generated from your proposed 3D layout. Check dimensions and fit before buying.',
      };
    }
    if (path === '/studio/photo') {
      const input = requests.photo.parse(raw);
      const original = new Uint8Array(Buffer.from(input.data, 'base64'));
      const image = await normalizeImage(original);
      return deps.images.put(
        ownerId,
        image,
        input.origin === 'listing-example'
          ? {
              label: 'listing example photo',
              originalName: input.name,
              originalSha256: sha256Of(original),
              permission: 'public listing photo shown as a Renovagent example',
            }
          : {
              label: 'studio photo',
              originalName: input.name,
              originalSha256: sha256Of(original),
              permission: 'uploaded by the owner',
            },
      );
    }
    if (path === '/studio/tier-showdown') {
      const input = requests.tierShowdown.parse(raw);
      const room = await stored(ownerId, input.sha256);
      const surfKey = `${ownerId}\n${input.sha256}`;
      let scan = await readCache(surfaceCache, 'surfaces', surfKey);
      if (!scan) {
        if (!deps.providers.surfaces)
          throw new DomainError(
            'VALIDATION',
            'Surface detection is unavailable in this environment',
          );
        deps.spend(ownerId, 'read');
        const media = imageMediaType(room.bytes);
        const format = media === 'image/png' ? 'png' : 'jpg';
        scan = await deps.providers.surfaces({ format, bytes: room.bytes });
        await writeCache(surfaceCache, 'surfaces', surfKey, scan, 400);
      }
      const scale = estimateRoomScaleFromSurfaces(
        scan,
        { width: room.record.width, height: room.record.height },
        { widthFt: input.roomWidthFt, lengthFt: input.roomLengthFt },
      );
      const targetSlots = resolveTargetSlots(input.prompt, scan).slice(0, 3);
      const poolsBySlot: Record<SwapSlot, CatalogSwapCandidate[]> = {
        floor: [],
        tile: [],
        countertop: [],
        fixture: [],
        lighting: [],
        'door-window': [],
      };
      let anyCatalogOk = false;
      await Promise.all(
        targetSlots.map(async (slot) => {
          const { items, ok } = await fetchConsumerSwaps(slot, 30);
          if (ok) anyCatalogOk = true;
          poolsBySlot[slot] = items;
        }),
      );
      const totalCandidates = targetSlots.reduce((sum, s) => sum + poolsBySlot[s].length, 0);
      if (totalCandidates === 0) {
        throw new DomainError(
          'STORAGE',
          anyCatalogOk
            ? 'No priced consumer finish listings matched those surfaces yet.'
            : 'Live materials catalog is temporarily unavailable — please retry.',
        );
      }
      const packages = buildThreeTierPackages(targetSlots, poolsBySlot, scale, scan.room.kind);
      const tiers = await Promise.all(
        packages.map(async (pkg) => {
          if (!input.renderPreviews || !pkg.lines.length) {
            return { ...pkg, preview: null, previewError: null as string | null };
          }
          const fetchedSwatches = (
            await Promise.all(pkg.swatchUrls.slice(0, 2).map((u) => fetchSafeSwatchImage(u)))
          ).filter((s): s is { bytes: Uint8Array; mediaType: string } => Boolean(s));
          const refHash = fetchedSwatches.length
            ? fetchedSwatches.map((s) => sha256Of(s.bytes)).join(',')
            : 'none';
          const cacheKey = `${ownerId}\n${sha256Of(
            new TextEncoder().encode(
              JSON.stringify({
                v: 'tier-showdown-v2',
                tier: pkg.tier,
                sha256: input.sha256,
                refHash,
                brief: pkg.combinedBrief,
              }),
            ),
          )}`;
          const cached = await readCache(restyleCache, 'restyle', cacheKey);
          if (cached && typeof cached.sha256 === 'string') {
            return {
              ...pkg,
              preview: {
                sha256: cached.sha256,
                cached: true,
                estimatedCostUsd: 0,
                model: String(cached.model ?? 'muse-image-2.0'),
              },
              previewError: null as string | null,
            };
          }
          try {
            deps.spend(ownerId, 'repaint');
            const edit = await deps.providers.repaint({
              image: { bytes: room.bytes, mediaType: imageMediaType(room.bytes) },
              references: fetchedSwatches,
              prompt: restylePrompt(
                pkg.lines.slice(0, 3).map((l) => ({
                  target: l.slotLabel,
                  becomes: l.candidate.title.slice(0, 100),
                })),
                undefined,
                {
                  mode: 'refresh',
                  hasReference: fetchedSwatches.length > 0,
                  brief: pkg.combinedBrief,
                },
              ),
            });
            const fitted = await fitImage(edit.bytes, room.record.width, room.record.height);
            const image = await deps.images.put(ownerId, fitted);
            await writeCache(
              restyleCache,
              'restyle',
              cacheKey,
              { sha256: image.sha256, model: edit.model },
              200,
            );
            return {
              ...pkg,
              preview: {
                sha256: image.sha256,
                cached: false,
                estimatedCostUsd: 0.01,
                model: edit.model,
              },
              previewError: null as string | null,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : '';
            const previewError = /limit|429|quota/i.test(msg)
              ? 'Preview limit reached — wait a few minutes and retry.'
              : /timeout|timed out/i.test(msg)
                ? 'Preview timed out — retry to render this tier.'
                : 'Preview render unavailable for this tier — retry.';
            return { ...pkg, preview: null, previewError };
          }
        }),
      );
      return {
        room: scan.room,
        scale,
        tiers,
      };
    }
    if (path === '/studio/audit-quote') {
      const input = requests.auditQuote.parse(raw);
      if (!input.bidText && !input.bidImageSha256) {
        throw new DomainError(
          'VALIDATION',
          'Paste contractor quote text or upload a photo of the estimate first',
        );
      }
      const images: { bytes: Uint8Array; mediaType: string }[] = [];
      if (input.bidImageSha256) {
        const storedBid = await stored(ownerId, input.bidImageSha256);
        images.push({ bytes: storedBid.bytes, mediaType: imageMediaType(storedBid.bytes) });
      }
      deps.spend(ownerId, 'read');
      const bidSchema = {
        type: 'object',
        additionalProperties: false,
        required: ['lines'],
        properties: {
          lines: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['description', 'category', 'quotedUsd', 'quantity', 'unit'],
              properties: {
                description: { type: 'string' },
                category: {
                  type: 'string',
                  enum: [
                    'floor',
                    'tile',
                    'countertop',
                    'fixture',
                    'lighting',
                    'door-window',
                    'plumbing',
                    'electrical',
                    'demo',
                    'labor',
                    'permit',
                    'other',
                  ],
                },
                quotedUsd: { type: 'number' },
                quantity: { type: ['number', 'null'] },
                unit: { type: ['string', 'null'] },
              },
            },
          },
        },
      } as const;
      const parsedRes = await deps.providers.read({
        schema: bidSchema,
        ...(images.length ? { images } : {}),
        prompt: `Extract every priced line item from this contractor renovation quote (${input.roomKind}, approx ${input.floorSqFt} sq ft). Do NOT invent prices or combine separate lines; only include items with an explicit dollar amount (quotedUsd > 0). Return JSON matching the schema.\n\nQuote text:\n${input.bidText || '(See attached estimate image)'}`,
      });
      const extracted = (parsedRes.result as { lines?: ParsedBidLine[] })?.lines ?? [];
      const validLines = extracted.filter(
        (l) =>
          typeof l.description === 'string' &&
          l.description.trim() &&
          Number.isFinite(l.quotedUsd) &&
          l.quotedUsd > 0,
      );
      if (!validLines.length) {
        throw new DomainError(
          'VALIDATION',
          'Could not find priced line items in that quote. Include dollar amounts for each line.',
        );
      }
      const catalogRanges: Partial<
        Record<SwapSlot, { minUnitUsd: number; maxUnitUsd: number; unit: string }>
      > = {};
      const catalogSlots = new Set<SwapSlot>(['floor', 'tile', 'countertop', 'fixture', 'lighting', 'door-window']);
      const neededSlots = [
        ...new Set(
          validLines
            .map((l) => l.category)
            .filter((c): c is SwapSlot => catalogSlots.has(c as SwapSlot)),
        ),
      ];
      await Promise.all(
        neededSlots.map(async (slot) => {
          const { items } = await fetchConsumerSwaps(slot, 30);
          const range = computeTrimmedCatalogRange(items);
          if (range) {
            catalogRanges[slot] = {
              minUnitUsd: range.minUnitUsd,
              maxUnitUsd: range.maxUnitUsd,
              unit: range.unit,
            };
          }
        }),
      );
      const report = auditContractorBid(validLines, {
        floorSqFt: input.floorSqFt,
        roomKind: input.roomKind,
        catalogRanges,
        ...(input.studioBudget ? { studioBudget: input.studioBudget } : {}),
      });
      return { ...report, model: parsedRes.model };
    }
    if (path === '/studio/quick-quote') {
      const input = requests.quickQuote.parse(raw);
      const room = await stored(ownerId, input.sha256);
      const surfKey = `${ownerId}\n${input.sha256}`;
      let scan = await readCache(surfaceCache, 'surfaces', surfKey);
      if (!scan) {
        if (!deps.providers.surfaces)
          throw new DomainError(
            'VALIDATION',
            'Surface detection is unavailable in this environment',
          );
        deps.spend(ownerId, 'read');
        const media = imageMediaType(room.bytes);
        const format = media === 'image/png' ? 'png' : 'jpg';
        scan = await deps.providers.surfaces({ format, bytes: room.bytes });
        await writeCache(surfaceCache, 'surfaces', surfKey, scan, 400);
      }
      const scale = estimateRoomScaleFromSurfaces(
        scan,
        { width: room.record.width, height: room.record.height },
        { widthFt: input.roomWidthFt, lengthFt: input.roomLengthFt },
      );
      const targetSlots = resolveTargetSlots(input.prompt, scan, input.slots);
      const slotPools = await Promise.all(
        targetSlots.map(async (slot) => {
          const { items } = await fetchConsumerSwaps(slot, 12);
          return { slot, items };
        }),
      );
      // Shortlist top 4 deterministic matches per slot, then refine with a single Jev call.
      const shortlisted = slotPools.flatMap(({ slot, items }) =>
        items
          .map((c) => ({ slot, c, base: scoreCatalogCandidate(c, input.prompt) }))
          .sort((a, b) => b.base - a.base || a.c.unitPrice - b.c.unitPrice)
          .slice(0, 4),
      );
      let jevJudged: Record<string, { fit: number; quality: number }> = {};
      if (shortlisted.length > 1) {
        try {
          const ranked = await judgeProducts(
            { request: input.prompt, design: `Room: ${scan.room.kind}` },
            shortlisted.map(({ slot, c }) => ({
              key: `${slot}:${c.id}`,
              requirement: `${SLOT_LABELS[slot]} matching "${input.prompt}"`,
              product: {
                name: c.title,
                manufacturer: c.seller,
                category: c.category,
                specs: {
                  unitPrice: c.unitPrice,
                  priceUnit: c.priceUnit,
                  ...Object.fromEntries(
                    Object.entries(c.specs ?? {}).filter(
                      (entry): entry is [string, string | number | boolean] =>
                        typeof entry[1] === 'string' ||
                        typeof entry[1] === 'number' ||
                        typeof entry[1] === 'boolean',
                    ),
                  ),
                },
                certifications: [],
              },
            })),
          );
          jevJudged = ranked.judged;
        } catch {
          // Deterministic scoring remains active when Jev is unavailable.
        }
      }
      const lines = targetSlots
        .map((slot: SwapSlot) => {
          const pool = shortlisted.filter((x) => x.slot === slot);
          if (!pool.length) return null;
          const scored = pool
            .map(({ c, base }) => {
              const j = jevJudged[`${slot}:${c.id}`];
              const fit = j ? Number((j.fit * 0.65 + base * 0.35).toFixed(3)) : base;
              return { c, fit };
            })
            .sort((a, b) => b.fit - a.fit || a.c.unitPrice - b.c.unitPrice);
          const best = scored[0]!;
          return buildQuoteLineItem(slot, best.c, scale, best.fit);
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const quote = summarizeRoomQuote(lines, scale);
      const combinedBrief = lines.length
        ? `Update only these surfaces in this ${scan.room.kind}: ${lines
            .map((l) => `${l.slotLabel}: ${l.candidate.title}`)
            .join('; ')}. Keep existing layout, architecture, windows, and camera angle unchanged.`.slice(
            0,
            600,
          )
        : input.prompt;

      let preview: { sha256: string; cached: boolean; estimatedCostUsd: number; model: string } | null =
        null;
      if (input.renderPreview && lines.length) {
        const primaryWithPhoto = lines.find((l) => l.candidate.imageUrl)?.candidate;
        const swatchRef = primaryWithPhoto?.imageUrl
          ? await fetchSafeSwatchImage(primaryWithPhoto.imageUrl)
          : null;
        const refHash = swatchRef ? sha256Of(swatchRef.bytes) : 'none';
        const cacheKey = `${ownerId}\n${sha256Of(
          new TextEncoder().encode(
            JSON.stringify({
              v: 'quick-quote-v1',
              sha256: input.sha256,
              refHash,
              brief: combinedBrief,
            }),
          ),
        )}`;
        const cached = await readCache(restyleCache, 'restyle', cacheKey);
        if (cached && typeof cached.sha256 === 'string') {
          preview = {
            sha256: cached.sha256,
            cached: true,
            estimatedCostUsd: 0,
            model: String(cached.model ?? 'muse-image-2.0'),
          };
        } else {
          deps.spend(ownerId, 'repaint');
          const edit = await deps.providers.repaint({
            image: { bytes: room.bytes, mediaType: imageMediaType(room.bytes) },
            references: swatchRef ? [swatchRef] : [],
            prompt: restylePrompt(
              lines.map((l) => ({ target: l.slotLabel, becomes: l.candidate.title.slice(0, 100) })),
              undefined,
              { mode: 'refresh', hasReference: !!swatchRef, brief: combinedBrief },
            ),
          });
          const fitted = await fitImage(edit.bytes, room.record.width, room.record.height);
          const image = await deps.images.put(ownerId, fitted);
          await writeCache(
            restyleCache,
            'restyle',
            cacheKey,
            { sha256: image.sha256, model: edit.model },
            200,
          );
          preview = {
            sha256: image.sha256,
            cached: false,
            estimatedCostUsd: 0.01,
            model: edit.model,
          };
        }
      }
      return {
        room: scan.room,
        floor: scan.floor,
        surfaces: scan.surfaces,
        ...quote,
        combinedBrief,
        preview,
      };
    }
    if (path === '/studio/surfaces') {
      const { sha256 } = requests.surfaces.parse(raw);
      const key = `${ownerId}\n${sha256}`;
      let result = await readCache(surfaceCache, 'surfaces', key);
      if (!result) {
        if (!deps.providers.surfaces)
          throw new DomainError(
            'VALIDATION',
            'Surface detection is unavailable in this environment',
          );
        const { bytes } = await stored(ownerId, sha256);
        deps.spend(ownerId, 'read');
        const media = imageMediaType(bytes);
        const format = media === 'image/png' ? 'png' : 'jpg';
        result = await deps.providers.surfaces({ format, bytes });
        await writeCache(surfaceCache, 'surfaces', key, result, 400);
      }
      return result;
    }
    if (path === '/studio/walls') {
      const { sha256 } = requests.walls.parse(raw);
      const key = `${ownerId}\n${sha256}`;
      let result = await readCache(wallCache, 'walls', key);
      if (!result) {
        const { bytes } = await stored(ownerId, sha256);
        deps.spend(ownerId, 'segment');
        const sam = await deps.providers.segment({
          image: { bytes, mediaType: imageMediaType(bytes) },
          phrase: 'wall',
        });
        const parsed = await parseSegmentation('wall', sam.text);
        if (parsed.width <= 0 || parsed.height <= 0)
          throw new DomainError(
            'STORAGE',
            'Wall outlines were unavailable for this photo. The photo can still be used without a wall-colour preview.',
          );
        result = {
          ...parsed,
          model: sam.model,
          runId: sam.runId,
        };
        await writeCache(wallCache, 'walls', key, result, 400);
      }
      return result;
    }
    if (path === '/studio/floor') {
      const { sha256, style } = requests.floor.parse(raw);
      const { bytes, record } = await stored(ownerId, sha256);
      deps.spend(ownerId, 'repaint');
      const laid = await layFloor(
        deps.providers.repaint,
        { bytes, width: record.width, height: record.height },
        floorStyle(style)!,
      );
      const image = await deps.images.put(ownerId, laid);
      return { ...image, model: laid.model, style, sourceSha256: sha256 };
    }
    if (path === '/studio/imagine') {
      const { text, room } = requests.imagine.parse(raw);
      deps.spend(ownerId, 'read');
      const colors = await paint();
      const result = await deps.providers.read({
        schema: imagineSchema,
        prompt: imaginePrompt(text, room, [...new Set(colors.map((c) => c.brand))]),
      });
      return {
        ...imagined(result.result, colors),
        model: result.model,
        runId: result.runId,
      };
    }
    if (path === '/studio/inspo') {
      const { sha256 } = requests.inspo.parse(raw);
      const key = `${ownerId}\n${sha256}`;
      const cached = await readCache(inspoCache, 'inspo', key);
      if (cached) return cached;
      const { bytes, record } = await stored(ownerId, sha256);
      const image = { bytes, mediaType: imageMediaType(bytes) };
      deps.spend(ownerId, 'read');
      const named = await deps.providers.read({
        schema: inspoSchema,
        images: [image],
        prompt: inspoPrompt,
      });
      const items = inspoItems(named.result);
      for (const _ of items) deps.spend(ownerId, 'segment');
      const outlined = await Promise.all(
        items.map(async (item) => {
          const sam = await deps.providers.segment({ image, phrase: item.phrase });
          const seg = await parseSegmentation(item.phrase, sam.text);
          return { ...item, segments: seg.segments, runId: sam.runId };
        }),
      );
      const result = {
        sha256,
        width: record.width,
        height: record.height,
        items: outlined,
        model: named.model,
        runId: named.runId,
      };
      await writeCache(inspoCache, 'inspo', key, result, 200);
      return result;
    }
    if (path === '/studio/material-photo-review/list') {
      const items = await listPhotoReviews(ownerId);
      return {
        items: items.map(({ _id: _omit, ownerId: _owner, ...rest }) => rest),
      };
    }
    if (path === '/studio/material-photo-review') {
      const input = requests.materialPhotoReview.parse(raw);
      const saved = await savePhotoReview(ownerId, {
        ...input,
        reason: 'manual',
      });
      const { _id: _omit, ownerId: _owner, ...rest } = saved;
      return { item: rest };
    }
    if (path === '/studio/restyle') {
      const input = requests.restyle.parse(raw);
      const room = await stored(ownerId, input.sha256);
      if (!input.inspo && !input.brief && !input.items.length)
        throw new DomainError('VALIDATION', 'Describe the room you want or add inspiration first');
      const inspo = input.inspo ? await stored(ownerId, input.inspo) : null;
      const swap = input.materialSwap;
      const swatchRef =
        !inspo && swap?.imageUrl ? await fetchSafeSwatchImage(swap.imageUrl) : null;
      const hasReference = !!inspo || !!swatchRef;
      // Cache identical direct-brief swaps by (room hash, reference hash, brief, mode, keep, paint)
      // so repeat clicks return instantly at $0 instead of re-running Muse Image.
      const refHash = inspo
        ? input.inspo!
        : swatchRef
          ? sha256Of(swatchRef.bytes)
          : (swap?.referenceAssetId ?? 'none');
      const restyleCacheKey = `${ownerId}\n${sha256Of(
        new TextEncoder().encode(
          JSON.stringify({
            v: 'material-swap-v1',
            sha256: input.sha256,
            refHash,
            items: input.items,
            brief: input.brief,
            mode: input.mode,
            keep: input.keep,
            paint: input.paint ?? null,
          }),
        ),
      )}`;
      const cachedRender = await readCache(restyleCache, 'restyle', restyleCacheKey);
      if (cachedRender) {
        return { ...cachedRender, cached: true, estimatedCostUsd: 0 };
      }
      const photos = [
        { bytes: room.bytes, mediaType: imageMediaType(room.bytes) },
        ...(inspo
          ? [{ bytes: inspo.bytes, mediaType: imageMediaType(inspo.bytes) }]
          : swatchRef
            ? [swatchRef]
            : []),
      ];
      // Direct swap brief (no inspiration photo or borrowed item list): skip the
      // extra vision-LLM mapping call and send the structured brief straight to
      // Muse Image — saves a full model call and ~10s per render.
      const directBrief = !inspo && !input.items.length && !!input.brief;
      let changes: { target: string; becomes: string }[];
      if (directBrief) {
        deps.spend(ownerId, 'repaint');
        changes = [{ target: 'selected surfaces', becomes: input.brief.slice(0, 120) }];
      } else {
        deps.spend(ownerId, 'read');
        deps.spend(ownerId, 'repaint');
        const mapped = await deps.providers.read({
          schema: restyleMapSchema,
          images: photos,
          prompt: restyleMapPrompt(input.items, input.paint, { ...input, hasReference }),
        });
        changes = restyleChanges(mapped.result);
        if (!changes.length && !input.paint)
          throw new DomainError(
            'VALIDATION',
            'Nothing in this room matches what you chose to borrow. Pick a paint or other items.',
          );
      }
      const edit = await deps.providers.repaint({
        image: photos[0]!,
        references: photos.slice(1),
        prompt: restylePrompt(changes, input.paint, { ...input, hasReference }),
      });
      const fitted = await fitImage(edit.bytes, room.record.width, room.record.height);
      const image = await deps.images.put(ownerId, fitted);
      let photoReview:
        | { queued: true; materialId: string; reason: 'missing_photo' | 'fetch_failed' }
        | undefined;
      if (swap && !swatchRef) {
        const reason = swap.imageUrl ? 'fetch_failed' : 'missing_photo';
        await savePhotoReview(ownerId, {
          materialId: swap.id,
          sku: swap.sku,
          title: swap.title,
          supplier: swap.supplier,
          slot: swap.slot,
          sourceUrl: swap.sourceUrl,
          attemptedImageUrl: swap.imageUrl,
          reason,
          capturedRenderSha256: image.sha256,
        });
        photoReview = { queued: true, materialId: swap.id, reason };
      }
      const payload = {
        ...image,
        model: edit.model,
        changes,
        sourceSha256: input.sha256,
        inspoSha256: input.inspo,
        mode: input.mode,
        keep: input.keep,
        usedMaterialReference: !!swatchRef,
        ...(swap
          ? {
              materialSwapId: swap.id,
              variantId: swap.variantId ?? null,
              referenceAssetId: swatchRef ? (swap.referenceAssetId ?? null) : null,
            }
          : {}),
        ...(photoReview ? { photoReview } : {}),
      };
      await writeCache(restyleCache, 'restyle', restyleCacheKey, payload, 200);
      return {
        ...payload,
        cached: false,
        estimatedCostUsd: 0.01,
      };
    }
    if (path === '/studio/read') {
      const input = requests.read.parse(raw);
      const all = [...input.photos, ...input.plans];
      const images = await Promise.all(
        all.map(async (s) => {
          const { bytes } = await stored(ownerId, s);
          return { bytes, mediaType: imageMediaType(bytes) };
        }),
      );
      deps.spend(ownerId, 'read');
      const n = input.photos.length;
      const [result, ceiling] = await Promise.all([
        deps.providers.read({
          schema: readSchema,
          images,
          prompt: readPrompt(n, input.plans.length),
        }),
        deps.providers
          .read({ schema: ceilingSchema, images: images.slice(0, n), prompt: ceilingPrompt(n) })
          .then((r) => ceilingFrom(r.result))
          .catch(() => ceilingFrom(null)),
      ]);
      const parsed = readResult.parse(result.result);
      if (input.photos.some((_, index) => !parsed.photos.some((p) => p.index === index)))
        throw new DomainError(
          'STORAGE',
          'Muse did not return every room photo. Retry analysis or open the studio without analysis.',
        );
      return {
        photos: parsed.photos
          .filter((p) => p.index >= 0 && p.index < n)
          // Each photo is one room, even if the model lists it twice.
          .filter((p, i, all) => all.findIndex((q) => q.index === p.index) === i)
          .map(({ approxWidthFt, approxLengthFt, ...p }) => ({
            ...p,
            sha256: input.photos[p.index]!,
            approxSize: roomSizeEstimate(approxWidthFt, approxLengthFt),
          })),
        plans: parsed.plans.filter(
          (p) => p.widthFt > 0 && p.widthFt < 100 && p.lengthFt > 0 && p.lengthFt < 100,
        ),
        ceiling: { ...ceiling, note: ceilingNote(ceiling) },
        model: result.model,
        runId: result.runId,
      };
    }
    return undefined;
  };
  return async (path: string, ownerId: string, raw: unknown): Promise<unknown> => {
    try {
      return await handle(path, ownerId, raw);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const labels: Record<string, string> = {
        '/studio/photo': 'Photo upload',
        '/studio/read': 'Room analysis',
        '/studio/quick-quote': 'Room redo estimate',
        '/studio/tier-showdown': '3-tier redo showdown',
        '/studio/audit-quote': 'Contractor quote audit',
        '/studio/surfaces': 'Surface detection',
        '/studio/walls': 'Wall outlines',
        '/studio/floor': 'Floor preview',
        '/studio/restyle': 'Room rendering',
        '/studio/model-render': '3D rendering',
        '/studio/imagine': 'Design request',
        '/studio/ideas': 'Room ideas',
        '/studio/inspo': 'Inspiration analysis',
      };
      if (error instanceof z.ZodError) {
        // Validate the request separately: provider output must not be reported as bad user input.
        const toKebab = (name: string) => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        const schema = Object.entries(requests).find(
          ([name]) => `/studio/${toKebab(name)}` === path,
        )?.[1];
        if (schema && !schema.safeParse(raw).success)
          throw new DomainError(
            'VALIDATION',
            `${labels[path] || 'Studio request'}: check the photo, text and file limits and try again.`,
          );
      }
      const detail = error instanceof Error ? error.message : '';
      const upstream = error as {
        status?: unknown;
        providerCode?: unknown;
        endpoint?: unknown;
        model?: unknown;
        keyFingerprint?: unknown;
      } | null;
      const status = upstream?.status;
      const reason =
        status === 404
          ? 'model or endpoint unavailable'
          : /not configured|401|403/i.test(detail)
            ? 'service configuration'
            : /429|rate limit|limit reached|overloaded|capacity/i.test(detail)
              ? 'provider busy'
              : /timed out|timeout/i.test(detail)
                ? 'provider timeout'
                : /unreachable|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|fetch failed/i.test(detail)
                  ? 'provider unreachable'
                  : error instanceof z.ZodError ||
                      /did not complete|exceeded limit|budget exhausted/i.test(detail)
                    ? 'unexpected provider result'
                    : 'service unavailable';
      // Never log upstream response text: it may contain private image data or credentials.
      // Machine signals (an HTTP status, a Node error code) carry no content and may be logged.
      const code = (error as { code?: unknown } | null)?.code;
      const signal =
        typeof status === 'number'
          ? ` (upstream ${status})`
          : typeof code === 'string' && code
            ? ` (${code})`
            : '';
      // These fields are set by our provider boundary from a closed set of values.
      const context = [
        upstream?.endpoint === '/responses' || upstream?.endpoint === '/images/edits'
          ? `endpoint=${upstream.endpoint}`
          : '',
        ['muse-spark-1.3', 'muse-image-1.0', 'sam-3.1'].includes(String(upstream?.model))
          ? `model=${upstream?.model}`
          : '',
        [
          'model_not_found',
          'file_not_found',
          'invalid_api_key',
          'billing_not_configured',
          'rate_limit_exceeded',
          'server_shutting_down',
          'service_overloaded',
          'backend_unavailable',
          'payload_too_large',
          'gateway_timeout',
          'content_policy_violation',
        ].includes(String(upstream?.providerCode))
          ? `code=${upstream?.providerCode}`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      // Key fingerprint is server-log-only: it never enters the message or details below.
      const fingerprint =
        typeof upstream?.keyFingerprint === 'string' &&
        /^[\w+./=-]{1,8}…[\w+./=-]{1,8}$|^short-key$/.test(upstream.keyFingerprint)
          ? ` key=${upstream.keyFingerprint}`
          : '';
      console.warn(
        `[studio] ${path}: ${reason}${signal}${context ? ` ${context}` : ''}${fingerprint}`,
      );
      // A dead key or model never heals on retry: say exactly what failed and
      // point at configuration instead of asking the user to try again.
      const configFailure =
        status === 401 ||
        status === 404 ||
        ['model_not_found', 'invalid_api_key', 'billing_not_configured'].includes(
          String(upstream?.providerCode),
        );
      const readFallback =
        path === '/studio/read'
          ? ' You can also open the studio without analysis and enter measurements yourself.'
          : '';
      throw new DomainError(
        'STORAGE',
        configFailure
          ? `${labels[path] || 'Studio request'} could not complete (${reason})${context ? `: ${context}` : ''}. Check the service configuration; this will not succeed on retry.${readFallback}`
          : `${labels[path] || 'Studio request'} could not complete (${reason}). Please retry.${readFallback}`,
        context ? { studioDiagnostic: context } : {},
      );
    }
  };
}
