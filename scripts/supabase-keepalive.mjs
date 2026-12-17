/**
 * Monitoreo automático y Keep Alive (solo lectura) para Ventas Dermas.
 *
 * - Ejecuta únicamente consultas GET de solo lectura sobre la tabla `products`.
 * - Utiliza exclusivamente la clave pública (anon / publishable), nunca claves privilegiadas.
 * - Registra métricas de disponibilidad, tiempo de respuesta y posibles errores.
 */

import fs from 'node:fs';

const SUPABASE_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const TIMEOUT_MS = 15000;
const REPORT_FILE = 'keepalive-report.json';

function formatArgentinaTime(date) {
  return new Intl.DateTimeFormat('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(date);
}

function writeSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, markdown + '\n', 'utf8');
  }
}

async function runReadOnlyCheck({ name, path, extraHeaders = {} }) {
  const start = Date.now();
  const url = `${SUPABASE_URL}${path}`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        Accept: 'application/json',
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const durationMs = Date.now() - start;
    const contentRange = response.headers.get('content-range');
    const rawBody = await response.text();

    if (!response.ok) {
      return {
        name,
        ok: false,
        httpStatus: response.status,
        durationMs,
        contentRange,
        error: `HTTP ${response.status}: ${rawBody.slice(0, 300)}`,
      };
    }

    let parsed = [];
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return {
        name,
        ok: false,
        httpStatus: response.status,
        durationMs,
        contentRange,
        error: 'La respuesta de Supabase no devolvió un JSON válido.',
      };
    }

    return {
      name,
      ok: true,
      httpStatus: response.status,
      durationMs,
      contentRange,
      rowsReturned: Array.isArray(parsed) ? parsed.length : 0,
      sampleBrands: Array.isArray(parsed)
        ? [...new Set(parsed.map((item) => item.brand).filter(Boolean))]
        : [],
    };
  } catch (err) {
    return {
      name,
      ok: false,
      httpStatus: null,
      durationMs: Date.now() - start,
      contentRange: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function extractTotalCount(contentRange) {
  if (!contentRange) return null;
  const parts = contentRange.split('/');
  if (parts.length !== 2) return null;
  const count = Number.parseInt(parts[1], 10);
  return Number.isNaN(count) ? null : count;
}

async function main() {
  const now = new Date();
  const timestampUtc = now.toISOString();
  const timestampArgentina = formatArgentinaTime(now);

  const report = {
    project: 'Ventas Dermas',
    table: 'products',
    timestampUtc,
    timestampArgentina,
    overallStatus: 'ERROR',
    totalProducts: null,
    checks: [],
    errorMessage: null,
  };

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    report.errorMessage =
      'Faltan configurar los secretos SUPABASE_URL y/o SUPABASE_ANON_KEY en GitHub Actions.';
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');
    console.error(`[ERROR] ${report.errorMessage}`);
    writeSummary(
      `## ❌ Error de configuración - Ventas Dermas\n\n` +
        `- **Fecha (Argentina):** ${timestampArgentina}\n` +
        `- **Detalle:** ${report.errorMessage}\n`
    );
    process.exit(1);
  }

  // Protección adicional: impedir el uso de claves privilegiadas (service_role / secret)
  if (SUPABASE_ANON_KEY.startsWith('sb_secret_')) {
    report.errorMessage =
      'Seguridad: Se detectó una clave privilegiada (sb_secret_). Configura únicamente la clave pública (NEXT_PUBLIC_SUPABASE_ANON_KEY).';
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');
    console.error(`[ERROR] ${report.errorMessage}`);
    writeSummary(`## ❌ Error de seguridad\n\n${report.errorMessage}\n`);
    process.exit(1);
  }

  console.log(`=== Monitoreo Keep Alive - Ventas Dermas ===`);
  console.log(`Fecha (Argentina): ${timestampArgentina}`);
  console.log(`Fecha (UTC):       ${timestampUtc}`);

  // Consulta 1: Ping liviano + conteo exacto de productos (solo lectura)
  const check1 = await runReadOnlyCheck({
    name: 'Ping y conteo de productos',
    path: '/rest/v1/products?select=id&limit=1',
    extraHeaders: { Prefer: 'count=exact' },
  });

  // Consulta 2: Lectura ligera de muestra con el mismo orden del catálogo (solo lectura)
  const check2 = await runReadOnlyCheck({
    name: 'Muestra ordenada del catálogo',
    path: '/rest/v1/products?select=id,brand&order=brand.asc,order_index.asc&limit=3',
  });

  report.checks = [check1, check2];
  report.totalProducts = extractTotalCount(check1.contentRange);

  const allChecksOk = check1.ok && check2.ok;
  const hasProducts = report.totalProducts === null || report.totalProducts > 0;

  if (allChecksOk && hasProducts) {
    report.overallStatus = 'OK';
  } else if (allChecksOk && !hasProducts) {
    report.overallStatus = 'ERROR';
    report.errorMessage = 'Supabase respondió, pero la tabla products devolvió 0 productos.';
  } else {
    report.overallStatus = 'ERROR';
    report.errorMessage = 'Una o más consultas de monitoreo fallaron.';
  }

  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');

  for (const check of report.checks) {
    if (check.ok) {
      console.log(
        `[OK] ${check.name} -> HTTP ${check.httpStatus} (${check.durationMs} ms) | Filas leídas: ${check.rowsReturned}`
      );
    } else {
      console.error(
        `[ERROR] ${check.name} -> HTTP ${check.httpStatus ?? 'N/A'} (${check.durationMs} ms) | ${check.error}`
      );
    }
  }

  console.log(`Total de productos detectados: ${report.totalProducts ?? 'No informado'}`);
  console.log(`Estado final: ${report.overallStatus}`);

  const summaryRows = report.checks
    .map(
      (c) =>
        `| ${c.name} | ${c.ok ? '✅ OK' : '❌ ERROR'} | ${c.httpStatus ?? 'N/A'} | ${c.durationMs} ms | ${c.ok ? `${c.rowsReturned} fila(s)` : c.error} |`
    )
    .join('\n');

  writeSummary(
    `## ${report.overallStatus === 'OK' ? '✅' : '❌'} Monitoreo Supabase - Ventas Dermas\n\n` +
      `- **Fecha (Argentina):** ${timestampArgentina}\n` +
      `- **Estado general:** **${report.overallStatus}**\n` +
      `- **Productos activos en catálogo:** **${report.totalProducts ?? 'N/A'}**\n\n` +
      `| Verificación | Estado | HTTP | Tiempo | Detalle |\n` +
      `| --- | --- | --- | --- | --- |\n` +
      `${summaryRows}\n`
  );

  if (report.overallStatus !== 'OK') {
    process.exit(1);
  }
}

main();
