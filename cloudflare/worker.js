const PUBLIC_SWAP_SLOTS = ['floor', 'tile', 'countertop', 'fixture', 'lighting', 'door-window'];
const ALLOWED_QUERY_SLOTS = [...PUBLIC_SWAP_SLOTS, 'rough-in'];

function isApiPath(pathname) {
  return (
    pathname === '/healthz' ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/oauth/') ||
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

function validHttpUrl(raw) {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim()) ? raw.trim() : null;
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
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 40) || 40));

  const targetSlots =
    slotParam === 'all'
      ? PUBLIC_SWAP_SLOTS
      : ALLOWED_QUERY_SLOTS.includes(slotParam)
        ? [slotParam]
        : null;
  if (!targetSlots) {
    return Response.json(
      { error: `Unknown slot: ${slotParam}`, swaps: [], counts: {} },
      { status: 400 },
    );
  }

  const underlaymentClause =
    slotParam === 'floor' && !q
      ? ` AND lower(COALESCE(json_extract(specs_json, '$.product_type'), '')) <> 'underlayment'`
      : '';

  const placeholders = targetSlots.map(() => '?').join(', ');
  const params = [...targetSlots];
  let where = `swap_slot IN (${placeholders})${underlaymentClause}`;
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
              evidence_status, observation_date, source_url, image_url,
              specs_json, needs_recheck, swap_slot
       FROM material_consumer_listings
       WHERE ${where}
       ORDER BY
         CASE WHEN image_url IS NOT NULL AND image_url <> '' THEN 0 ELSE 1 END ASC,
         price_unit ASC,
         unit_price ASC,
         observation_date DESC
       LIMIT ?`,
    )
      .bind(...params)
      .all(),
    env.MATERIALS_DB.prepare(
      `SELECT swap_slot, COUNT(*) AS n
       FROM material_consumer_listings
       WHERE swap_slot IN (${PUBLIC_SWAP_SLOTS.map(() => '?').join(', ')})
         AND lower(COALESCE(json_extract(specs_json, '$.product_type'), '')) <> 'underlayment'
       GROUP BY swap_slot`,
    )
      .bind(...PUBLIC_SWAP_SLOTS)
      .all(),
  ]);

  const counts = Object.fromEntries(PUBLIC_SWAP_SLOTS.map((s) => [s, 0]));
  for (const row of countsRes.results || []) {
    if (row.swap_slot in counts) counts[row.swap_slot] = Number(row.n || 0);
  }

  const swaps = (rowsRes.results || []).map((row) => {
    const specs = safeSpecs(row.specs_json);
    const imageUrl = validHttpUrl(row.image_url);
    const sourceUrl = validHttpUrl(row.source_url);
    const visualAssets = imageUrl
      ? [
          {
            id: `source-photo:${String(row.id)}`,
            role: 'product_photo',
            url: imageUrl,
            exactVariant: true,
            rights: 'source-linked',
          },
        ]
      : [];
    return {
      id: String(row.id),
      variantId: null,
      slot: String(row.swap_slot || 'other'),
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
      needsRecheck: Boolean(row.needs_recheck),
      sourceUrl,
      imageUrl,
      visualAssets,
      specs,
    };
  });

  return Response.json(
    {
      source: 'materials.renovagent.app',
      view: 'material_consumer_listings',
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
