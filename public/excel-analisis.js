(() => {
  "use strict";
  const byId = id => document.getElementById("excel-" + id);
  const normalize = value => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const text = value => String(value ?? "").trim();
  const validOPA = value => !!text(value) && !["NA", "SINOPA", "NINGUNO", "NINGUNA"].includes(normalize(value)) && text(value) !== "-";
  const stages = [
    "Concepto Enviado", "Concepto Aprobado", "Pre-Producción Enviada",
    "Pre-Producción Aprobada", "Fotos de Producción Enviada",
    "Fotos de Producción Aprobada", "Muestras Finales Enviadas",
    "Aprobada / Cerrada", "Cancelado"
  ];
  const aliases = {
    opa: ["NUMERODEOPA", "NUMEROOPA", "NUMEROOFOPA", "NUMOPA", "NOOPA", "NROOPA", "OPA", "IDOPA", "CODIGOOPA"],
    project: ["PROYECTO", "NOMBREDELPROYECTO", "PROJECT"],
    brand: ["MARCA", "MARCACASALICENCIATARIA", "CASALICENCIATARIA", "LICENCIANTE"],
    type: ["TIPODEPRODUCTO", "TIPOPRODUCTO", "PRODUCTTYPE"],
    status: ["ESTADOPLATAFORMA", "ESTADODEPLATAFORMA", "ESTADO", "STATUS"],
    product: ["NOMBREDEPRODUCTOENOPA", "NOMBREDEPRODUCTO", "PRODUCTO"],
    modified: ["ULTIMAMODIFICACION", "FECHADEMODIFICACION", "MTIME", "MODIFIEDAT", "UPDATEDAT"]
  };
  const stageFields = ["CONCEPTOENVIADO", "CONCEPTOAPROBADO", "PREPRODUCCIONENVIADA", "PREPRODUCCIONAPROBADA",
    "FOTOSDEPRODUCCIONENVIADA", "FOTOSDEPRODUCCIONAPROBADA", "MUESTRASFINALESENVIADAS", "APROBADACERRADA"];
  function stageIndex(value) {
    const n = normalize(value);
    if (n.includes("CANCEL")) return 8;
    if (n.includes("CERRAD") || n.includes("APROBACIONFINAL") || n.includes("APROBADAFINAL")) return 7;
    if (n.includes("MUESTRASFINALES")) return 6;
    const approved = n.includes("APROBAD");
    const sent = n.includes("ENVIAD");
    if (n.includes("FOTOS") && n.includes("PRODUCCION")) return approved ? 5 : 4;
    if (n.includes("PREPRODUCCION")) return approved ? 3 : 2;
    if (n.includes("CONCEPTO")) return approved ? 1 : (sent ? 0 : 0);
    return -1;
  }
  function dateValue(value) {
    const s = text(value);
    const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (dmy) return Date.UTC(+dmy[3], +dmy[2]-1, +dmy[1]);
    if (/^\d{4}-\d\d-\d\d/.test(s)) return Date.parse(s) || 0;
    return 0;
  }
  function element(tag, value, className) {
    const node = document.createElement(tag);
    if (value != null) node.textContent = String(value);
    if (className) node.className = className;
    return node;
  }
  function message(value, error = false) {
    byId("message").textContent = value;
    byId("message").classList.toggle("error", error);
  }
  let rows = [], sheetNames = [], detailLimit = 100, loadNumber = 0;
  let library;
  function loadLibrary() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!library) library = new Promise((resolve, reject) => {
      const script = element("script");
      script.src = "/xlsx.full.min.js";
      script.onload = () => window.XLSX ? resolve(window.XLSX) : reject(new Error("No se pudo abrir el lector de Excel."));
      script.onerror = () => reject(new Error("No se pudo cargar el lector de Excel."));
      document.head.appendChild(script);
    }).catch(error => { library = null; throw error; });
    return library;
  }
  function parseWorkbook(xlsx, buffer) {
    let sheetData;
    try {
      const workbook = xlsx.read(buffer, { type:"array", cellDates:false });
      sheetData = workbook.SheetNames.map(name => ({
        name, matrix:xlsx.utils.sheet_to_json(workbook.Sheets[name], { header:1, raw:false, defval:"", blankrows:false })
      }));
    } catch (excelError) {
      // SeaTable exports are ZIP archives containing content.json, even when named .xlsx.
      let content;
      try {
        const archive = xlsx.CFB.read(new Uint8Array(buffer), { type:"array" });
        const entry = xlsx.CFB.find(archive, "content.json");
        if (!entry?.content) throw excelError;
        content = JSON.parse(new TextDecoder("utf-8").decode(entry.content));
      } catch (_) { throw new Error("El archivo no es un Excel válido ni una exportación reconocida de SeaTable."); }
      if (!Array.isArray(content.tables)) throw new Error("La exportación de SeaTable no contiene tablas.");
      sheetData = content.tables.filter(table => Array.isArray(table.columns) &&
        table.columns.some(col => aliases.opa.includes(normalize(col.name)))).map(table => {
        const columns = table.columns.filter(col => Object.values(aliases).some(names => names.includes(normalize(col.name))) ||
          stageFields.includes(normalize(col.name)));
        const matrix = [columns.map(col => col.name)];
        for (const row of table.rows || []) matrix.push(columns.map(col => {
          const value = row[col.key];
          return typeof value === "string" || typeof value === "number" ? String(value) : "";
        }));
        return { name:table.name, matrix };
      });
      if (!sheetData.length) throw new Error("La exportación no contiene tablas con una columna OPA.");
    }
    const all = [], sheets = [], skipped = [];
    for (const { name, matrix } of sheetData) {
      let headerIndex = -1;
      for (let i = 0; i < Math.min(30, matrix.length); i++) {
        if (matrix[i].some(cell => aliases.opa.includes(normalize(cell)))) { headerIndex = i; break; }
      }
      if (headerIndex < 0) { skipped.push(name); continue; }
      sheets.push(name);
      const headers = matrix[headerIndex].map(normalize);
      const index = Object.fromEntries(Object.entries(aliases).map(([key, options]) => [key, headers.findIndex(h => options.includes(h))]));
      const dateIndexes = stageFields.map(h => headers.indexOf(h));
      for (const cells of matrix.slice(headerIndex + 1)) {
        const get = key => index[key] >= 0 ? text(cells[index[key]]) : "";
        const opa = get("opa");
        if (!validOPA(opa)) continue;
        const status = get("status");
        let rank = stageIndex(status), stageDate = 0;
        const createdDate = dateIndexes[0] >= 0 ? dateValue(cells[dateIndexes[0]]) : 0;
        const inferStage = rank < 0;
        dateIndexes.forEach((col, i) => {
          if (col >= 0 && text(cells[col]) && !["PENDIENTE", "N A", "-"].includes(text(cells[col]).toUpperCase())) {
            const d = dateValue(cells[col]);
            if (d) { stageDate = Math.max(stageDate, d); if (inferStage) rank = Math.max(rank, i); }
          }
        });
        if (rank < 0 && stageDate) {
          dateIndexes.forEach((col, i) => { if (col >= 0 && dateValue(cells[col])) rank = Math.max(rank, i); });
        }
        all.push({ opa, sheet:name, brand:get("brand") || name, project:get("project") || "Sin proyecto",
          type:get("type") || "Sin tipo", product:get("product"), status:rank >= 0 ? stages[rank] : (status || "Sin estado"),
          rank, modified:dateValue(get("modified")), createdDate, stageDate });
      }
    }
    return { rows:dedupeRows(all), sheets, skipped, total:all.length };
  }
  function dedupeRows(all) {
    const unique = new Map();
    for (const row of all) {
      const key = row.opa.toUpperCase().replace(/\s+/g, "");
      const old = unique.get(key);
      const replace = !old || (row.modified && old.modified && row.modified !== old.modified ? row.modified > old.modified
          : row.stageDate !== old.stageDate && row.stageDate && old.stageDate ? row.stageDate > old.stageDate
          : row.rank >= old.rank);
      if (replace) {
        if (old && old.createdDate) row.createdDate = row.createdDate ? Math.min(row.createdDate, old.createdDate) : old.createdDate;
        unique.set(key, row);
      } else if (old && !old.createdDate && row.createdDate) old.createdDate = row.createdDate;
    }
    return [...unique.values()];
  }
  function fillSelect(id, label, values) {
    const select = byId(id);
    const previous = select.value;
    select.replaceChildren(new Option(label, ""));
    [...new Set(values)].sort((a,b) => a.localeCompare(b, "es")).forEach(v => select.add(new Option(v,v)));
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  }
  const globalFilterDefs = [
    ["sheet", "Todas las hojas", "sheet"], ["brand", "Todas las marcas", "brand"],
    ["project", "Todos los proyectos", "project"], ["type", "Todos los tipos", "type"]
  ];
  function filteredRows() {
    const filters = [["sheet","sheet"],["brand","brand"],["project","project"],["type","type"]];
    const from = dateValue(byId("date-from").value);
    const to = dateValue(byId("date-to").value);
    return rows.filter(row => filters.every(([id,key]) => !byId(id).value || row[key] === byId(id).value) &&
      ((!from && !to) || (row.createdDate && (!from || row.createdDate >= from) && (!to || row.createdDate < to + 86400000))));
  }
  function refreshGlobalFilters() {
    let eligible = rows.filter(row => {
      const from = dateValue(byId("date-from").value), to = dateValue(byId("date-to").value);
      return ((!from && !to) || (row.createdDate && (!from || row.createdDate >= from) && (!to || row.createdDate < to + 86400000)));
    });
    for (const [id, label, key] of globalFilterDefs) {
      fillSelect(id, label, eligible.map(row => row[key]));
      const value = byId(id).value;
      if (value) eligible = eligible.filter(row => row[key] === value);
    }
  }
  async function copyOPA(value, button) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        const input = element("textarea"); input.value = value;
        input.style.position = "fixed"; input.style.opacity = "0"; document.body.append(input);
        input.select();
        if (!document.execCommand("copy")) throw new Error("El navegador bloqueó el copiado.");
        input.remove();
      }
      button.textContent = "✓"; button.title = "OPA copiada";
      setTimeout(() => { button.textContent = "⧉"; button.title = "Copiar número de OPA"; }, 1200);
    } catch (_) {
      button.title = "No se pudo copiar. Selecciona el número de OPA y cópialo.";
    }
  }
  function countBy(list, key) {
    const counts = new Map();
    list.forEach(r => counts.set(r[key], (counts.get(r[key]) || 0) + 1));
    return [...counts].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0], "es"));
  }
  function bars(target, entries, total) {
    const box = byId(target);
    box.replaceChildren();
    if (!entries.length) { box.append(element("p", "Sin datos para estos filtros.")); return; }
    entries.forEach(([label, count]) => {
      const line = element("div", null, "excel-bar-row");
      const track = element("div", null, "excel-bar-track");
      const fill = element("div", null, "excel-bar-fill");
      fill.style.width = (total ? count / total * 100 : 0) + "%";
      track.append(fill);
      line.append(element("span", label), track, element("strong", count.toLocaleString("es")));
      box.append(line);
    });
  }
  function renderMatrix(list) {
    const group = byId("group").value;
    const labels = countBy(list, group).map(([label]) => label);
    const statuses = [...new Set(list.map(r => r.status))].sort((a,b) => {
      const ai = stageIndex(a), bi = stageIndex(b);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    const counts = new Map();
    list.forEach(row => {
      const key = JSON.stringify([row[group], row.status]);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    const table = element("table"), head = element("thead"), header = element("tr"), body = element("tbody");
    ["Grupo", ...statuses, "Total"].forEach(v => header.append(element("th", v)));
    head.append(header);
    labels.forEach(label => {
      const line = element("tr");
      let total = 0;
      line.append(element("td", label));
      statuses.forEach(status => {
        const value = counts.get(JSON.stringify([label,status])) || 0;
        total += value;
        line.append(element("td", value.toLocaleString("es")));
      });
      line.append(element("td", total.toLocaleString("es")));
      body.append(line);
    });
    table.append(head, body);
    byId("matrix").replaceChildren(table);
  }
  function render() {
    const list = filteredRows();
    const cancelled = list.filter(r => r.rank === 8).length;
    const closed = list.filter(r => r.rank === 7).length;
    const active = list.length - cancelled;
    const cards = [
      ["Proyectos", new Set(list.map(r => r.project).filter(p => p !== "Sin proyecto")).size, "#254bb7", "#eaf0ff"],
      ["OPAs activas", active, "#2454cf", "#eaf1ff"],
      ["En proceso", active-closed, "#b45309", "#fff5df"],
      ["Aprobadas / cerradas", closed, "#087b43", "#e6f8ed"],
      ["Canceladas", cancelled, "#b91c1c", "#fff0f0"]
    ];
    byId("cards").replaceChildren(...cards.map(([label,value,accent,tint]) => {
      const card = element("div", null, "excel-card");
      card.style.setProperty("--accent", accent); card.style.setProperty("--tint", tint);
      card.append(element("small", label), element("strong", value.toLocaleString("es")));
      return card;
    }));
    bars("status-chart", countBy(list,"status"), list.length);
    bars("project-chart", countBy(list,"project"), list.length);
    renderMatrix(list);
    renderDetail(list);
  }
  let detailSource = [];
  const detailKeys = ["brand", "project", "type", "status"];
  function filteredDetailRows(list) {
    const search = normalize(byId("detail-opa").value);
    return list.filter(r => (!search || normalize(r.opa).includes(search)) &&
      detailKeys.every(key => !byId("detail-" + key).value || r[key] === byId("detail-" + key).value));
  }
  function renderDetail(list) {
    detailSource = list;
    let eligible = list;
    const detailLabels = { brand:"Todas las marcas", project:"Todos los proyectos", type:"Todos los tipos", status:"Todos los estados" };
    for (const key of detailKeys) {
      fillSelect("detail-" + key, detailLabels[key], eligible.map(row => row[key]).filter(Boolean));
      const value = byId("detail-" + key).value;
      if (value) eligible = eligible.filter(row => row[key] === value);
    }
    const filtered = filteredDetailRows(list);
    byId("download-report").disabled = !filtered.length;
    byId("detail-count").textContent = filtered.length.toLocaleString("es") + " OPAs encontradas";
    const table = element("table"), head = element("thead"), hr = element("tr"), body = element("tbody");
    ["OPA","Marca","Proyecto","Tipo de producto","Fecha de creación","Último estado"].forEach(h => hr.append(element("th", h)));
    head.append(hr);
    filtered.slice(0,detailLimit).forEach(r => {
      const tr = element("tr");
      const opaCell = element("td", null, "excel-opa-cell");
      opaCell.append(element("span", r.opa));
      const copy = element("button", "⧉", "excel-copy-opa");
      copy.type = "button"; copy.title = "Copiar número de OPA"; copy.setAttribute("aria-label", "Copiar OPA " + r.opa);
      copy.addEventListener("click", () => copyOPA(r.opa, copy));
      opaCell.append(copy); tr.append(opaCell);
      [r.brand,r.project,r.type,r.createdDate ? new Date(r.createdDate).toLocaleDateString("es-CO", { timeZone:"UTC" }) : "—",r.status].forEach(v => tr.append(element("td",v)));
      body.append(tr);
    });
    table.append(head,body);
    const detail = byId("detail");
    detail.replaceChildren(table);
    if (filtered.length > detailLimit) {
      const more = element("button", "Mostrar más (" + (filtered.length-detailLimit).toLocaleString("es") + " restantes)", "excel-more");
      more.type = "button";
      more.onclick = () => { detailLimit += 100; renderDetail(detailSource); };
      detail.append(more);
    }
  }
  function renderOPASearch() {
    const query = normalize(byId("opa-search").value);
    const box = byId("opa-results");
    box.replaceChildren();
    if (!query) return;
    const matches = filteredRows().filter(row => normalize(row.opa).includes(query));
    matches.sort((a, b) => Number(normalize(b.opa) === query) - Number(normalize(a.opa) === query));
    if (!matches.length) {
      box.append(element("p", "No se encontró esa OPA en los archivos cargados."));
      return;
    }
    box.append(element("p", matches.length.toLocaleString("es") + " OPAs encontradas."));
    for (const row of matches.slice(0, 25)) {
      const card = element("div", null, "excel-opa-result");
      card.append(element("strong", row.opa), element("span", row.status, "excel-opa-status"));
      const details = [row.brand, row.project, row.type, row.product].filter(Boolean).join(" · ");
      card.append(element("small", details));
      box.append(card);
    }
    if (matches.length > 25) box.append(element("p", "Escribe más caracteres para acotar los resultados."));
  }
  byId("opa-search").addEventListener("input", renderOPASearch);
  byId("opa-search").addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); renderOPASearch(); }
  });
  function changeDetail() { detailLimit = 100; renderDetail(detailSource); }
  byId("detail-opa").addEventListener("input", changeDetail);
  detailKeys.forEach(key => byId("detail-" + key).addEventListener("change", changeDetail));
  byId("detail-clear").onclick = () => {
    byId("detail-opa").value = "";
    detailKeys.forEach(key => { byId("detail-" + key).value = ""; });
    changeDetail();
  };
  ["date-from", "date-to"].forEach(id => byId(id).addEventListener("change", () => {
    refreshGlobalFilters(); detailLimit = 100; render(); renderOPASearch();
  }));
  byId("date-clear").addEventListener("click", () => {
    byId("date-from").value = ""; byId("date-to").value = "";
    refreshGlobalFilters(); detailLimit = 100; render(); renderOPASearch();
  });
  byId("download-report").addEventListener("click", async () => {
    const matches = filteredDetailRows(detailSource);
    if (!matches.length) return;
    const button = byId("download-report"), status = byId("export-message");
    button.disabled = true;
    status.textContent = "Preparando el Excel…";
    try {
      const xlsx = await loadLibrary();
      const data = matches.map(row => ({
        "Número de OPA": row.opa,
        "Hoja": row.sheet,
        "Marca": row.brand,
        "Proyecto": row.project,
        "Tipo de producto": row.type,
        "Nombre del producto": row.product || "",
        "Fecha de creación (Concepto enviado)": row.createdDate ? new Date(row.createdDate).toLocaleDateString("es-CO", { timeZone:"UTC" }) : "",
        "Estado": row.status
      }));
      const workbook = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(workbook, xlsx.utils.json_to_sheet(data), "Detalle de OPAs");
      const date = new Date().toISOString().slice(0, 10);
      xlsx.writeFile(workbook, "informe-opas-" + date + ".xlsx");
      status.textContent = "Informe descargado con " + matches.length.toLocaleString("es") + " OPAs y los filtros aplicados.";
    } catch (error) {
      status.textContent = "No se pudo crear el Excel. " + error.message;
    } finally {
      button.disabled = !filteredDetailRows(detailSource).length;
    }
  });
  ["sheet","brand","project","type"].forEach(id => byId(id).addEventListener("change", () => { detailLimit = 100; refreshGlobalFilters(); render(); renderOPASearch(); }));
  byId("group").addEventListener("change", () => {
    renderMatrix(filteredRows());
  });
  function showFiles(files) {
      rows = dedupeRows(files.flatMap(f => f.rows));
      sheetNames = [...new Set(files.flatMap(f => f.sheets))]; detailLimit = 100;
      const rowsWithCreationDate = rows.filter(row => row.createdDate).length;
      byId("date-coverage").textContent = rowsWithCreationDate.toLocaleString("es") + " de " + rows.length.toLocaleString("es") + " OPAs tienen fecha de Concepto enviado.";
      refreshGlobalFilters();
      byId("results").hidden = false;
      renderOPASearch();
      render();
  }
  let localFiles = [], sharedFiles = new Map(), sharedSession = "", refreshing = false, publishing = false;
  let publicReport = null, publicReportRequest = null, publicReportCheckedAt = 0;
  const sessionToken = () => window._authSesionActual?.token || "";
  async function sharedApi(action, data = {}) {
    const token = sessionToken();
    if (!token) throw new Error("Inicia sesión para usar los análisis compartidos.");
    const response = await fetch("/api/excel-analysis", {
      method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ action, token, ...data })
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "No se pudo acceder a los análisis compartidos.");
    return result;
  }
  function shareStatus(text) { byId("share-status").textContent = text; }
  const sharedDateFormatter = new Intl.DateTimeFormat("es-CO", {
    dateStyle: "medium", timeStyle: "short", timeZone: "America/Bogota"
  });
  function sharedDate(value) {
    const date = new Date(value || "");
    return Number.isFinite(date.getTime()) ? sharedDateFormatter.format(date) : "";
  }
  async function loadPublicReport() {
    if (publicReportRequest) return publicReportRequest;
    if (Date.now() - publicReportCheckedAt < 300000) return;
    publicReportRequest = (async () => {
      const box = byId("public-report");
      try {
        const response = await fetch("/excel-publicado.json", { cache:"no-cache" });
        if (!response.ok) throw new Error("No se pudo cargar el informe publicado.");
        const report = await response.json();
        if (!Array.isArray(report.rows) || !report.rows.length || !Array.isArray(report.sheets))
          throw new Error("El informe publicado no contiene datos.");
        const changed = !publicReport || publicReport.uploadedAt !== report.uploadedAt;
        publicReport = report;
        publicReportCheckedAt = Date.now();
        box.textContent = report.name + " · " + report.rows.length.toLocaleString("es") + " OPAs · Publicado " +
          sharedDate(report.uploadedAt) + " (hora de Colombia)";
        if (changed && localReady) updateLocal();
      } catch (error) {
        box.textContent = publicReport ? "Se conserva la última copia publicada." : error.message;
        publicReportCheckedAt = Date.now();
      }
    })().finally(() => { publicReportRequest = null; });
    return publicReportRequest;
  }
  const fileNameKey = name => String(name || "").trim().toLocaleLowerCase("es");
  function latestPublications(files) {
    const latest = new Map();
    for (const file of files) {
      const key = fileNameKey(file.name);
      const previous = latest.get(key);
      if (!previous || (Date.parse(file.uploadedAt) || 0) > (Date.parse(previous.uploadedAt) || 0)) {
        latest.set(key, file);
      }
    }
    return [...latest.values()].sort((a, b) => (Date.parse(b.uploadedAt) || 0) - (Date.parse(a.uploadedAt) || 0));
  }
  function drawShared() {
    const box = byId("shared-list");
    box.replaceChildren();
    const latest = [...sharedFiles.values()]
      .map(file => Date.parse(file.uploadedAt || ""))
      .filter(Number.isFinite)
      .sort((a, b) => b - a)[0];
    if (latest !== undefined) {
      box.append(element("p", "Última publicación · " + sharedDate(latest) + " (hora de Colombia)"));
    }
    for (const file of sharedFiles.values()) {
      const line = element("div", null, "excel-library-row");
      line.append(element("span", file.name + " · " + file.rows.length.toLocaleString("es") + " OPAs" +
        (file.uploadedBy ? " · " + file.uploadedBy : "") +
        (sharedDate(file.uploadedAt) ? " · Compartido " + sharedDate(file.uploadedAt) : "")));
      box.append(line);
    }
    if (!sharedFiles.size) box.append(element("p", "No hay análisis compartidos cargados."));
  }
  async function refreshShared() {
    const token = sessionToken();
    if (!token) {
      if (sharedSession) { sharedFiles.clear(); sharedSession = ""; drawShared(); updateLocal(); }
      shareStatus("El informe público está disponible arriba. Las publicaciones adicionales requieren sesión."); return;
    }
    if (refreshing) return;
    refreshing = true;
    try {
      if (sharedSession !== token) { sharedFiles.clear(); sharedSession = token; }
      const result = await sharedApi("list");
      const next = new Map();
      // Una nueva publicación con el mismo nombre reemplaza la versión visible.
      for (const meta of latestPublications(result.files)) {
        let file = sharedFiles.get(meta.id);
        if (!file) file = (await sharedApi("get", { ids:[meta.id] })).files[0];
        if (file) next.set(meta.id, file);
      }
      if (sessionToken() !== token) return;
      const changed = sharedFiles.size !== next.size || [...next.keys()].some(id => !sharedFiles.has(id));
      sharedFiles = next;
      if (changed) { drawShared(); updateLocal(); }
      shareStatus(sharedFiles.size + " análisis compartidos disponibles · Consultado " + sharedDate(Date.now()) + " (hora de Colombia).");
    } catch (e) { shareStatus(e.message); }
    finally { refreshing = false; }
  }
  async function publishLocal(items = localFiles) {
    if (publishing) return;
    if (!sessionToken()) { shareStatus("Inicia sesión para publicar los análisis."); return; }
    const pending = items.filter(item => !item.sharedId);
    if (!pending.length) { shareStatus("No hay archivos locales pendientes de publicar."); return; }
    publishing = true;
    byId("share-local").disabled = true;
    try {
      for (const item of pending) {
        shareStatus("Publicando " + item.file.name + "…");
        const result = await sharedApi("publish", { name:item.file.name, rows:item.parsed.rows, sheets:item.parsed.sheets });
        item.sharedId = result.file.id;
        saveLocal();
      }
      await refreshShared();
      shareStatus(pending.length + " análisis publicados.");
    } catch (e) { shareStatus(e.message); }
    finally { publishing = false; byId("share-local").disabled = false; }
  }
  byId("share-local").onclick = () => publishLocal();
  byId("share-refresh").onclick = refreshShared;
  let localReady = false, syncing = false;
  async function syncShared() {
    if (!localReady || syncing) return;
    syncing = true;
    try {
      await loadPublicReport();
      // Reanuda publicaciones pendientes de visitas anteriores cuando hay sesión.
      if (sessionToken() && localFiles.some(item => !item.sharedId)) await publishLocal();
      else await refreshShared();
    } finally { syncing = false; }
  }
  window.ExcelAnalysis = { open:syncShared };
  setInterval(() => {
    if (!document.hidden && byId("file").closest("#tab-excel")?.classList.contains("active")) syncShared();
  }, 60000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && byId("file").closest("#tab-excel")?.classList.contains("active")) syncShared();
  });
  let db, writes = Promise.resolve();
  function openStorage() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("dashboard-excel-local", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("session");
      request.onsuccess = () => { db = request.result; resolve(); };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("El almacenamiento está ocupado."));
    });
  }
  function readStorage() {
    return new Promise((resolve, reject) => {
      const request = db.transaction("session", "readonly").objectStore("session").get("files");
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
  }
  function saveLocal() {
    const snapshot = localFiles.slice();
    writes = writes.catch(() => {}).then(() => new Promise((resolve, reject) => {
      if (!db) { reject(new Error("Almacenamiento local no disponible.")); return; }
      const transaction = db.transaction("session", "readwrite");
      transaction.objectStore("session").put(snapshot, "files");
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("Guardado interrumpido."));
    }));
    writes.catch(() => message("No se pudieron guardar los Excel en este navegador. Revisa el espacio disponible.", true));
  }
  function drawLocalFiles() {
    const box = byId("library-list");
    box.replaceChildren();
    byId("clear").disabled = !localFiles.length;
    if (!localFiles.length) { box.append(element("p", "No hay archivos seleccionados.")); return; }
    localFiles.forEach((item, index) => {
      const line = element("div", null, "excel-library-row");
      line.append(element("span", item.file.name + " · " + item.parsed.rows.length.toLocaleString("es") + " OPAs" +
        (item.sharedId ? " · Publicado" : " · Local, pendiente de publicar")));
      const remove = element("button", "Quitar");
      remove.type = "button";
      remove.onclick = async () => {
        if (!await confirmRemove("¿Deseas borrar el Excel " + item.file.name + " de este navegador?")) return;
        const currentIndex = localFiles.indexOf(item);
        if (currentIndex >= 0) localFiles.splice(currentIndex, 1);
        updateLocal(); saveLocal();
      };
      line.append(remove); box.append(line);
    });
  }
  function updateLocal() {
    drawLocalFiles();
    const sharedNames = new Set([...sharedFiles.values()].map(file => fileNameKey(file.name)));
    const publicName = publicReport ? fileNameKey(publicReport.name) : "";
    const sources = [
      ...localFiles.filter(item => fileNameKey(item.file.name) !== publicName &&
        (!item.sharedId || !sharedNames.has(fileNameKey(item.file.name)))).map(item => item.parsed),
      ...[...sharedFiles.values()].filter(file => fileNameKey(file.name) !== publicName),
      ...(publicReport ? [publicReport] : [])
    ];
    if (!sources.length) {
      rows = []; byId("results").hidden = true;
      message("Selecciona uno o varios archivos para analizarlos en este navegador."); return;
    }
    showFiles(sources);
    message((publicReport ? "1 informe público · " : "") + localFiles.length + " archivos locales · " +
      sharedFiles.size + " compartidos · " + rows.length.toLocaleString("es") + " OPAs únicas.");
  }
  function confirmRemove(description) {
    const dialog = byId("remove-dialog");
    if (!dialog || typeof dialog.showModal !== "function") return Promise.resolve(window.confirm(description));
    if (dialog.open) return Promise.resolve(false);
    byId("remove-description").textContent = description;
    dialog.returnValue = "no";
    return new Promise(resolve => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once:true });
      dialog.showModal();
    });
  }
  byId("clear").onclick = async () => {
    if (!await confirmRemove("¿Deseas borrar todos los Excel locales de este navegador?")) return;
    ++loadNumber; localFiles = []; updateLocal(); saveLocal();
  };
  drawLocalFiles();
  byId("file").disabled = true;
  byId("clear").disabled = true;
  (async () => {
    try {
      await openStorage();
      localFiles = await readStorage();
      updateLocal();
    } catch (_) {
      message("El navegador no permite guardar los Excel localmente. Podrás analizarlos durante esta visita.", true);
    } finally {
      byId("file").disabled = false;
      byId("clear").disabled = !localFiles.length;
      localReady = true;
      if (byId("file").closest("#tab-excel")?.classList.contains("active")) syncShared();
    }
  })();
  byId("file").addEventListener("change", async event => {
    const files = [...event.target.files];
    if (!files.length) return;
    const current = ++loadNumber;
    const parsedFiles = [], errors = [];
    message("Leyendo " + files.length + " archivos…");
    try {
      const xlsx = await loadLibrary();
      for (const file of files) {
        try {
          if (file.size > 20 * 1024 * 1024) throw new Error("supera los 20 MB");
          const parsed = parseWorkbook(xlsx, await file.arrayBuffer());
          if (!parsed.rows.length) throw new Error("no tiene una columna OPA con datos");
          // Store only the analysis and file metadata, not the entire SeaTable archive.
          parsedFiles.push({ file:{ name:file.name, size:file.size, lastModified:file.lastModified }, parsed });
        } catch (e) { errors.push(file.name + ": " + e.message); }
      }
      if (current !== loadNumber) return;
      for (const item of parsedFiles) {
        if (!localFiles.some(old => old.file.name === item.file.name && old.file.size === item.file.size && old.file.lastModified === item.file.lastModified)) localFiles.push(item);
      }
      updateLocal();
      saveLocal();
      if (sessionToken() && parsedFiles.length) await publishLocal(localFiles.filter(item =>
        parsedFiles.some(parsed => parsed.file.name === item.file.name && parsed.file.lastModified === item.file.lastModified)));
      if (errors.length) message(errors.join(" · "), true);
    } catch (error) {
      if (current === loadNumber) message(error.message || "No se pudo leer el archivo.", true);
    } finally { if (current === loadNumber) event.target.value = ""; }
  });
})();
