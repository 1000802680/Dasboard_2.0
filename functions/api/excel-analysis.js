import { getAuthenticatedUser } from "../_lib/auth.js";

const PREFIX = "excel-analysis/workbooks/";
const FILE_PREFIX = "excel-analysis/files/";
const MAX_FILE = 20 * 1024 * 1024;

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function validId(id) {
  return typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
}

export async function onRequestPost({ request, env }) {
  try {
    const bucket = env.DASHBOARD_EXCEL;
    if (!bucket) return json({ ok: false, error: "El almacenamiento compartido no está configurado." }, 503);
    const multipart = (request.headers.get("content-type") || "").includes("multipart/form-data");
    const input = multipart ? Object.fromEntries(await request.formData()) : await request.json();
    const user = await getAuthenticatedUser(input.token, env);
    if (!user) return json({ ok: false, error: "Inicia sesión para abrir o guardar Excel compartidos." }, 401);

    if (input.action === "list") {
      const files = [];
      let cursor;
      do {
        const page = await bucket.list({ prefix: PREFIX, cursor, include: ["customMetadata"] });
        for (const object of page.objects) {
          const m = object.customMetadata || {};
          files.push({ id: object.key.slice(PREFIX.length, -5), name: decodeURIComponent(m.name || "Excel"),
            uploadedAt: m.uploadedAt || "", uploadedBy: decodeURIComponent(m.uploadedBy || ""), count: Number(m.count || 0) });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      files.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
      return json({ ok: true, files });
    }

    // Share only the analysis fields. A .dtable can contain unrelated tables.
    if (input.action === "publish" && !multipart) {
      const name = String(input.name || "Archivo").slice(0, 200);
      if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > 100000 ||
          !Array.isArray(input.sheets)) return json({ ok: false, error: "El análisis no es válido." }, 400);
      const fields = ["opa", "sheet", "brand", "project", "type", "product", "status"];
      const rows = input.rows.map(row => ({
        ...Object.fromEntries(fields.map(key => [key, String(row?.[key] ?? "").slice(0, 500)])),
        rank: Number.isFinite(row?.rank) ? row.rank : -1,
        modified: Number(row?.modified) || 0, stageDate: Number(row?.stageDate) || 0
      }));
      const sheets = input.sheets.map(s => String(s).slice(0, 200));
      const id = crypto.randomUUID();
      const meta = { name, uploadedAt: new Date().toISOString(), uploadedBy: String(user.username || "").slice(0, 100) };
      await bucket.put(PREFIX + id + ".json", JSON.stringify({ ...meta, id, rows, sheets }),
        { httpMetadata: { contentType: "application/json" }, customMetadata: {
          name: encodeURIComponent(meta.name), uploadedAt: meta.uploadedAt,
          uploadedBy: encodeURIComponent(meta.uploadedBy), count: String(rows.length)
        } });
      return json({ ok: true, file: { ...meta, id, count: rows.length } });
    }

    if (input.action === "save" && multipart) {
      const file = input.file;
      if (!file || typeof file.arrayBuffer !== "function" || file.size > MAX_FILE || !file.size)
        return json({ ok: false, error: "El archivo debe tener contenido y pesar hasta 20 MB." }, 400);
      let data;
      try { data = JSON.parse(String(input.data || "")); } catch (_) {}
      if (!data || !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 100000 || !Array.isArray(data.sheets))
        return json({ ok: false, error: "El resumen del Excel no es válido." }, 400);
      const id = crypto.randomUUID();
      const meta = { name: String(file.name || "Excel").slice(0, 200), uploadedAt: new Date().toISOString(),
        uploadedBy: String(user.username || "").slice(0, 100), count: String(data.rows.length) };
      await bucket.put(FILE_PREFIX + id, await file.arrayBuffer());
      await bucket.put(PREFIX + id + ".json", JSON.stringify({ ...meta, id, rows: data.rows, sheets: data.sheets }),
        { httpMetadata: { contentType: "application/json" }, customMetadata: { ...meta,
          name: encodeURIComponent(meta.name), uploadedBy: encodeURIComponent(meta.uploadedBy) } });
      return json({ ok: true, file: { ...meta, id, count: data.rows.length } });
    }

    if (input.action === "get" && Array.isArray(input.ids) && input.ids.length <= 100 && input.ids.every(validId)) {
      const files = [];
      for (const id of [...new Set(input.ids)]) {
        const object = await bucket.get(PREFIX + id + ".json");
        if (!object) return json({ ok: false, error: "Uno de los Excel seleccionados ya no está disponible." }, 404);
        files.push(await object.json());
      }
      return json({ ok: true, files });
    }
    if (input.action === "download" && validId(input.id)) {
      const object = await bucket.get(FILE_PREFIX + input.id);
      if (!object) return json({ ok: false, error: "Archivo no encontrado." }, 404);
      return new Response(object.body, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
    }
    return json({ ok: false, error: "Acción no disponible." }, 400);
  } catch (error) {
    return json({ ok: false, error: error.message || "No se pudo acceder a los Excel compartidos." }, 500);
  }
}
