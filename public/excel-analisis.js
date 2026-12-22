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
    const workbook = xlsx.read(buffer, { type:"array", cellDates:false });
    const all = [], sheets = [], skipped = [];
    for (const name of workbook.SheetNames) {
      const matrix = xlsx.utils.sheet_to_json(workbook.Sheets[name], { header:1, raw:false, defval:"", blankrows:false });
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
          rank, modified:dateValue(get("modified")), stageDate });
      }
    }
    return { rows:dedupeRows(all), sheets, skipped, total:all.length };
  }
  function dedupeRows(all) {
    const unique = new Map();
    for (const row of all) {
      const key = row.opa.toUpperCase().replace(/\s+/g, "");
      const old = unique.get(key);
      if (!old || (row.modified && old.modified && row.modified !== old.modified ? row.modified > old.modified
          : row.stageDate !== old.stageDate && row.stageDate && old.stageDate ? row.stageDate > old.stageDate
          : row.rank >= old.rank)) unique.set(key, row);
    }
    return [...unique.values()];
  }
  function fillSelect(id, label, values) {
    const select = byId(id);
    select.replaceChildren(new Option(label, ""));
    [...new Set(values)].sort((a,b) => a.localeCompare(b, "es")).forEach(v => select.add(new Option(v,v)));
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
    const filters = [["sheet","sheet"],["brand","brand"],["project","project"],["type","type"]];
    const list = rows.filter(row => filters.every(([id,key]) => !byId(id).value || row[key] === byId(id).value));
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
    const table = element("table"), head = element("thead"), hr = element("tr"), body = element("tbody");
    ["OPA","Marca","Proyecto","Tipo de producto","Estado"].forEach(h => hr.append(element("th", h)));
    head.append(hr);
    list.slice(0,detailLimit).forEach(r => {
      const tr = element("tr");
      [r.opa,r.brand,r.project,r.type,r.status].forEach(v => tr.append(element("td",v)));
      body.append(tr);
    });
    table.append(head,body);
    const detail = byId("detail");
    detail.replaceChildren(table);
    if (list.length > detailLimit) {
      const more = element("button", "Mostrar más (" + (list.length-detailLimit).toLocaleString("es") + " restantes)", "excel-more");
      more.type = "button";
      more.onclick = () => { detailLimit += 100; render(); };
      detail.append(more);
    }
  }
  ["sheet","brand","project","type"].forEach(id => byId(id).addEventListener("change", () => { detailLimit = 100; render(); }));
  byId("group").addEventListener("change", () => {
    const filters = [["sheet","sheet"],["brand","brand"],["project","project"],["type","type"]];
    renderMatrix(rows.filter(row => filters.every(([id,key]) => !byId(id).value || row[key] === byId(id).value)));
  });
  function showFiles(files) {
      rows = dedupeRows(files.flatMap(f => f.rows));
      sheetNames = [...new Set(files.flatMap(f => f.sheets))]; detailLimit = 100;
      fillSelect("sheet", "Todas las hojas", sheetNames);
      fillSelect("brand", "Todas las marcas", rows.map(r => r.brand));
      fillSelect("project", "Todos los proyectos", rows.map(r => r.project));
      fillSelect("type", "Todos los tipos", rows.map(r => r.type));
      byId("results").hidden = false;
      render();
  }
  const token = () => window._authSesionActual?.token || "";
  async function api(action, data = {}) {
    const session = token();
    if (!session) throw new Error("Inicia sesión para guardar o abrir Excel compartidos.");
    const response = await fetch("/api/excel-analysis", {
      method:"POST", headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ action, token:session, ...data })
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "No se pudo acceder a los Excel.");
    return result;
  }
  let saved = [], selected = new Set(), pending = [], opened = false, saving = false;
  function drawLibrary() {
    const box = byId("library-list");
    box.replaceChildren();
    if (!saved.length) { box.append(element("p", "Aún no hay Excel compartidos.")); return; }
    saved.forEach(file => {
      const line = element("div", null, "excel-library-row");
      const label = element("label");
      const check = element("input"); check.type = "checkbox"; check.checked = selected.has(file.id);
      check.onchange = () => check.checked ? selected.add(file.id) : selected.delete(file.id);
      label.append(check, element("span", file.name + " · " + file.count.toLocaleString("es") + " OPAs · " +
        (file.uploadedAt ? new Date(file.uploadedAt).toLocaleString("es-CO", { timeZone:"America/Bogota" }) : "") +
        (file.uploadedBy ? " · " + file.uploadedBy : "")));
      const download = element("button", "Descargar"); download.type = "button";
      download.onclick = async () => {
        try {
          const response = await fetch("/api/excel-analysis", { method:"POST", headers:{ "Content-Type":"application/json" },
            body:JSON.stringify({ action:"download", token:token(), id:file.id }) });
          if (!response.ok) throw new Error("No se pudo descargar el Excel.");
          const url = URL.createObjectURL(await response.blob());
          const a = element("a"); a.href = url; a.download = file.name; a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (e) { message(e.message, true); }
      };
      line.append(label, download); box.append(line);
    });
  }
  async function refreshLibrary() {
    if (!token()) { byId("library-list").replaceChildren(element("p", "Inicia sesión para ver los archivos compartidos.")); return; }
    try {
      const result = await api("list");
      saved = result.files;
      selected = new Set([...selected].filter(id => saved.some(f => f.id === id)));
      drawLibrary();
      if (!opened && saved.length) {
        selected.add(saved[0].id); drawLibrary();
        await openSelected();
      }
    } catch (e) { byId("library-list").replaceChildren(element("p", e.message)); }
  }
  async function openSelected() {
    if (!selected.size) { message("Selecciona uno o varios Excel compartidos.", true); return; }
    message("Abriendo Excel compartidos…");
    try {
      const files = [];
      for (const id of selected) files.push(...(await api("get", { ids:[id] })).files);
      showFiles(files); opened = true;
      message(files.length + " Excel compartidos · " + rows.length.toLocaleString("es") + " OPAs únicas.");
    } catch (e) { message(e.message, true); }
  }
  async function savePending() {
    if (saving) return;
    if (!token()) { message("Inicia sesión para guardar los Excel y compartirlos.", true); return; }
    saving = true;
    byId("save-pending").disabled = true;
    try {
    const savedIds = [];
    while (pending.length) {
      const item = pending[0];
      try {
        const form = new FormData();
        form.set("action", "save"); form.set("token", token()); form.set("file", item.file);
        form.set("data", JSON.stringify({ rows:item.parsed.rows, sheets:item.parsed.sheets }));
        const response = await fetch("/api/excel-analysis", { method:"POST", body:form });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || "No se pudo guardar.");
        savedIds.push(result.file.id); pending.shift();
      } catch (e) { message(item.file.name + " · " + e.message + " Los archivos pendientes se pueden reintentar.", true); break; }
    }
    byId("save-pending").hidden = !pending.length;
    if (savedIds.length) {
      selected = new Set(savedIds);
      await refreshLibrary();
      if (!pending.length) message(savedIds.length + " Excel guardados y compartidos.");
    }
    } finally {
      saving = false;
      byId("save-pending").disabled = false;
    }
  }
  byId("refresh").onclick = refreshLibrary;
  byId("open").onclick = openSelected;
  byId("save-pending").onclick = savePending;
  window.ExcelAnalysis = { open:refreshLibrary };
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
          parsedFiles.push({ file, parsed });
        } catch (e) { errors.push(file.name + ": " + e.message); }
      }
      if (current !== loadNumber) return;
      if (!parsedFiles.length) throw new Error(errors.join(" · ") || "No se encontraron OPAs.");
      pending.push(...parsedFiles);
      showFiles(parsedFiles.map(f => f.parsed)); opened = true;
      byId("save-pending").hidden = false;
      message(parsedFiles.length + " Excel leídos · " + rows.length.toLocaleString("es") + " OPAs únicas." +
        (errors.length ? " · " + errors.join(" · ") : ""), errors.length > 0);
      if (token()) await savePending();
      else message("Vista local lista. Inicia sesión y pulsa Guardar archivos pendientes para compartir.");
    } catch (error) {
      if (current === loadNumber) message(error.message || "No se pudo leer el archivo.", true);
    } finally {
      if (current === loadNumber) event.target.value = "";
    }
  });
})();
