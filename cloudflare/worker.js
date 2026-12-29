const SLOT_CATEGORIES = {
  floor: ['flooring', 'waterproof-lvp', 'waterproof-lvp-import'],
  tile: ['porcelain', 'gauged-panels', 'tile-setting'],
  countertop: ['slabs', 'prefab-countertops', 'decorative-surfaces'],
  fixture: ['plumbing-fixtures', 'bath-fixtures', 'cabinetry', 'cabinet-hardware', 'appliances'],
  lighting: ['recessed-lighting', 'lighting'],
  'door-window': ['doors-windows'],
};

const CATEGORY_TO_SLOT = Object.fromEntries(
  Object.entries(SLOT_CATEGORIES).flatMap(([slot, cats]) => cats.map((c) => [c, slot])),
);

const ALL_SWAP_CATEGORIES = Object.keys(CATEGORY_TO_SLOT);

function isApiPath(pathname) {
  return (
    pathname === '/healthz' ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/.well-known/')
  );
}

function safeSpecs(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function handleMaterialSwaps(url, env) {
  if (!env.MATERIALS_DB) {
    return Response.json(
      { error: 'Materials database binding not configured', swaps: [], counts: {} },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  const slotParam = (url.searchParams.get('slot') || 'floor').trim().toLowerCase();
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const includeWholesale = url.searchParams.get('includeWholesale') === '1';
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 40) || 40));

  const targetCategories =
    slotParam === 'all' ? ALL_SWAP_CATEGORIES : SLOT_CATEGORIES[slotParam] || null;
  if (!targetCategories) {
    return Response.json(
      { error: `Unknown slot: ${slotParam}`, swaps: [], counts: {} },
      { status: 400 },
    );
  }

  const wholesaleClause = includeWholesale
    ? ''
    : ` AND category <> 'waterproof-lvp-import' AND COALESCE(evidence_status, '') <> 'advertised-wholesale'`;
  const underlaymentClause =
    slotParam === 'floor' && !q
      ? ` AND lower(COALESCE(json_extract(specs_json, '$.product_type'), '')) <> 'underlayment'`
      : '';
  const activeClause = `COALESCE(availability, 'unknown') <> 'unavailable' AND COALESCE(evidence_status, '') NOT IN ('unavailable', 'stale')${wholesaleClause}`;

  const placeholders = targetCategories.map(() => '?').join(', ');
  const params = [...targetCategories];
  let where = `category IN (${placeholders}) AND ${activeClause}${underlaymentClause}`;
  if (q) {
    const like = `%${q}%`;
    where += ` AND (lower(description) LIKE ? OR lower(seller) LIKE ? OR lower(sku) LIKE ? OR lower(COALESCE(specs_json, '')) LIKE ?)`;
    params.push(like, like, like, like);
  }
  params.push(limit);

  const [rowsRes, countsRes] = await Promise.all([
    env.MATERIALS_DB.prepare(
      `SELECT id, category, seller, sku, description, package_price, package_unit,
              quantity_per_package, unit_price, price_unit, availability,
              evidence_status, observation_date, source_url, image_url, specs_json
       FROM material_listing_specs
       WHERE ${where}
       ORDER BY unit_price ASC, observation_date DESC
       LIMIT ?`,
    )
      .bind(...params)
      .all(),
    env.MATERIALS_DB.prepare(
      `SELECT category, COUNT(*) AS n
       FROM material_listing_specs
       WHERE category IN (${ALL_SWAP_CATEGORIES.map(() => '?').join(', ')})
         AND ${activeClause}
         AND lower(COALESCE(json_extract(specs_json, '$.product_type'), '')) <> 'underlayment'
       GROUP BY category`,
    )
      .bind(...ALL_SWAP_CATEGORIES)
      .all(),
  ]);

  const counts = Object.fromEntries(Object.keys(SLOT_CATEGORIES).map((s) => [s, 0]));
  for (const row of countsRes.results || []) {
    const s = CATEGORY_TO_SLOT[row.category];
    if (s) counts[s] = (counts[s] || 0) + Number(row.n || 0);
  }

  const swaps = (rowsRes.results || []).map((row) => {
    const specs = safeSpecs(row.specs_json);
    return {
      id: String(row.id),
      slot: CATEGORY_TO_SLOT[row.category] || 'other',
      category: String(row.category),
      seller: String(row.seller),
      sku: String(row.sku || ''),
      title: String(row.description),
      packagePrice: Number(row.package_price),
      packageUnit: String(row.package_unit),
      quantityPerPackage: Number(row.quantity_per_package),
      unitPrice: Number(row.unit_price),
      priceUnit: String(row.price_unit),
      observationDate: String(row.observation_date || ''),
      evidenceStatus: String(row.evidence_status || 'indicative'),
      availability: String(row.availability || 'unknown'),
      sourceUrl:
        typeof row.source_url === 'string' && /^https?:\/\//i.test(row.source_url)
          ? row.source_url
          : null,
      imageUrl:
        typeof row.image_url === 'string' && /^https?:\/\//i.test(row.image_url)
          ? row.image_url
          : null,
      specs,
    };
  });

  return Response.json(
    {
      source: 'materials.renovagent.app',
      slot: slotParam,
      counts,
      swaps,
    },
    {
      headers: {
        'cache-control': 'public, max-age=60',
      },
    },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/api/materials/swaps') {
      return handleMaterialSwaps(url, env);
    }
    if (!isApiPath(url.pathname)) {
      return new Response('Not found', { status: 404 });
    }
    const origin = (env.API_ORIGIN || '').replace(/\/+$/, '');
    if (!origin) {
      return new Response('Backend not configured', { status: 503 });
    }
    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(request.headers);
    headers.set('host', target.host);
    headers.set('x-forwarded-host', url.host);
    headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
    const upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    });
  },
};
