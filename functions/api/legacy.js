import { createDashboardRow, deleteDashboardOPA, discoverTableNames, getDashboardColumnName, getDashboardColumnType, getDashboardFileDownloadLink, getDashboardRow, getDashboardSnapshotStatus, loadDashboardRecords, reconcileDashboardAfterOPASearch, refreshForNewTables, requestDashboardRefresh, searchDashboardRecordsByOPA, updateDashboardRow } from "../_lib/seatable.js";
import { getAuthenticatedUser, recordBusinessAudit } from "../_lib/auth.js";

const ESTADOS = [
  "Concepto Enviado", "Concepto Aprobado", "Pre-Producción Enviada",
  "Pre-Producción Aprobada", "Fotos de Producción Enviada",
  "Fotos de Producción Aprobada", "Muestras Finales Enviadas",
  "Aprobada / Cerrada", "Cancelado",
];
// Se pueden editar los campos de negocio mostrados en la tarjeta de vista
// previa. LF queda fuera porque sus archivos se administran con la carga segura.
const EDITABLE_FIELDS = new Set(["O", "P", "T", "TE", "M", "TR", "PO", "B2B", "B2C", "D", "NP", "OBS", "PJ", "SO", "MR", "ME", "GE", "E", "F", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "FM"]);
const NUMERIC_FIELDS = new Set(["MR", "ME"]);

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const { functionName, args = [] } = await request.json();
    let value;
    switch (functionName) {
      case "adminRecuperarDashboard": {
        const user = await getAuthenticatedUser(args[0], env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión como administrador para recuperar la sincronización." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        const isAdmin = String(user.rol || "").toUpperCase() === "ADMINISTRADOR" || user.permisos?.panel_admin === true;
        if (!isAdmin) return Response.json({ ok: false, error: "Esta acción está disponible solo para administradores." }, { status: 403, headers: { "Cache-Control": "no-store" } });
        // La sesión se valida aquí; la actualización queda ligada a esta
        // solicitud para que Cloudflare no cancele la tarea al vencer waitUntil.
        const refresh = await requestDashboardRefresh(env, context);
        const registros = [];
        value = {
          ok: true,
          registros,
          totalRegistros: refresh.totalRegistros,
          etag: `snapshot-v5-${refresh.totalRegistros}-${refresh.updatedAt}`,
          actualizandoEnSegundoPlano: refresh.refreshing,
          actualizado: !refresh.refreshing,
          fechaActualizacion: new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" }),
        };
        break;
      }
      case "obtenerDatosDashboard":
      case "actualizarDashboardDatos": {
        if (functionName === "actualizarDashboardDatos") {
          // Mantener esta solicitud abierta durante el escaneo: una tarea
          // waitUntil se cancela a los 30 segundos y dejaba el badge pendiente.
          const refresh = await requestDashboardRefresh(env, context);
          value = {
            registros: [],
            totalRegistros: refresh.totalRegistros,
            etag: `snapshot-v5-${refresh.totalRegistros}-${refresh.updatedAt}`,
            fechaActualizacion: new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" }),
            actualizandoEnSegundoPlano: refresh.refreshing,
            actualizado: !refresh.refreshing,
          };
          break;
        }
        const snapshot = await refreshForNewTables(env, context);
        const registros = recordsForBrowser(snapshot.records);
        value = {
          registros,
          totalRegistros: registros.length,
          etag: fastEtag(registros, snapshot.updatedAt),
          updatedAt: Number(snapshot.updatedAt) || 0,
          fechaActualizacion: snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleString("es-CO", { timeZone: "America/Bogota" }) : "",
          actualizandoEnSegundoPlano: snapshot.refreshing,
        };
        break;
      }
      case "obtenerChecksumDashboard": {
        // Solo consulta una ficha pequeña; evita parsear el snapshot de miles de filas.
        const status = await getDashboardSnapshotStatus(env, context);
        value = {
          ...status,
          totalFilas: status.totalRegistros,
          fechaActualizacion: status.updatedAt ? new Date(status.updatedAt).toISOString() : "",
          actualizandoEnSegundoPlano: status.refreshing,
        };
        break;
      }
      case "obtenerEstadosDashboard":
        value = ESTADOS;
        break;
      case "obtenerEstadoCacheDashboard":
        value = { disponible: false, edadSegundos: null, fecha: null };
        break;
      case "obtenerAnalisisDashboard": {
        const registros = await loadDashboardRecords(env);
        value = buildAnalysis(registros);
        break;
      }
      case "searchOPAByNumber": {
        const user = await getAuthenticatedUser(args[1], env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión para buscar OPAs." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        const query = String(args[0] || "").trim().toLocaleLowerCase();
        if (query.length < 2) value = { ok: false, error: "Ingresa al menos 2 caracteres para buscar." };
        else {
          const resultados = await searchDashboardRecordsByOPA(env, query);
          // La búsqueda es la lectura puntual más fresca de la fila; úsala para
          // reparar el cursor de esa hoja y compartir el delta sin una lectura
          // completa de todas las filas.
          if (resultados.length) {
            try { await reconcileDashboardAfterOPASearch(env, resultados, context); }
            catch (error) { console.warn("No se pudo reconciliar la copia desde la búsqueda OPA:", error?.message || error); }
          }
          value = {
            ok: true,
            resultados: await Promise.all(resultados.map(async (r) => ({
              hoja: r.H || "SeaTable", fila: "", rowId: r._id || "", numeroOPA: r.O || "", estadoPlataforma: r.E || "",
              proyecto: r.P || "", tipoProducto: r.T || "", territorio: r.TR || "",
              personaje: r.PJ || "", subOpa: r.SO || "", fechaUltima: latestDate(r),
              // Las imágenes se generan en una petición secundaria para no
              // retrasar la aparición de las filas de búsqueda.
              imagenes: [], guiaImagenes: [],
              guiaEnlace: normalizeGuideValue(r.GE).link,
              fechas: { F: r.F, F1: r.F1, F2: r.F2, F3: r.F3, F4: r.F4, F5: r.F5, F6: r.F6, F7: r.F7, F8: r.F8, FM: r.FM },
              headers: {
                F1: "Concepto Enviado", F2: "Concepto Aprobado", F3: "Pre-Producción Enviada",
                F4: "Pre-Producción Aprobada", F5: "Fotos de Producción Enviada",
                F6: "Fotos de Producción Aprobada", F7: "Muestras Finales Enviadas",
                F8: "Aprobada / Cerrada", FM: "Fecha Envío de Muestras",
              },
              todasLasFechas: r,
            }))),
          };
        }
        break;
      }
      case "eliminarOPA": {
        const [sessionToken, selectorInput] = args;
        const user = await getAuthenticatedUser(sessionToken, env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión como administrador para eliminar una OPA." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        if (String(user.rol || "").toUpperCase() !== "ADMINISTRADOR") {
          return Response.json({ ok: false, error: "Solo un usuario con rol Administrador puede eliminar OPAs." }, { status: 403, headers: { "Cache-Control": "no-store" } });
        }
        const selector = {
          numeroOPA: String(selectorInput?.numeroOPA || "").trim(),
          proyecto: String(selectorInput?.proyecto || "").trim(),
          marca: String(selectorInput?.marca || "").trim(),
          hoja: String(selectorInput?.hoja || "").trim(),
          rowId: String(selectorInput?.rowId || "").trim(),
        };
        if (selector.numeroOPA.length < 2 || !selector.proyecto || !selector.marca || !selector.hoja) {
          return Response.json({ ok: false, error: "No se recibieron los datos completos de la fila seleccionada." }, { status: 400, headers: { "Cache-Control": "no-store" } });
        }
        // Relee SeaTable y valida la identidad completa de la selección. El
        // número, proyecto, marca, hoja e ID deben apuntar a una sola fila.
        const filasActuales = await searchDashboardRecordsByOPA(env, selector.numeroOPA);
        const filaSeleccionada = filasActuales.filter((row) =>
          String(row.O || "").trim().toLocaleLowerCase() === selector.numeroOPA.toLocaleLowerCase() &&
          normalizeHeader(row.P) === normalizeHeader(selector.proyecto) &&
          normalizeHeader(row.M) === normalizeHeader(selector.marca) &&
          String(row.H || "").trim() === selector.hoja && (!selector.rowId || String(row._id || "").trim() === selector.rowId)
        );
        if (filaSeleccionada.length !== 1) {
          return Response.json({ ok: false, error: "La fila seleccionada ya cambió o no coincide con OPA, proyecto y marca. Actualiza la tabla y vuelve a intentar; no se eliminó nada." }, { status: 409, headers: { "Cache-Control": "no-store" } });
        }
        selector.rowId = String(filaSeleccionada[0]._id || "").trim();
        if (!selector.rowId) return Response.json({ ok: false, error: "SeaTable no identificó la fila para eliminar. No se borró ningún dato." }, { status: 409, headers: { "Cache-Control": "no-store" } });
        const eliminado = await deleteDashboardOPA(env, filaSeleccionada, selector, context);
        try {
          await scheduleBusinessAudit(context, env, {
            username: user.username, role: user.rol, action: "ELIMINAR_OPA",
            detail: { registrosEliminados: eliminado.registrosEliminados, proyecto: eliminado.proyecto, marca: eliminado.marca, eliminacionPermanente: true },
            opa: eliminado.numeroOPA, table: eliminado.hojas.join(", "), row: selector.rowId,
          });
        } catch (auditError) { console.warn("La OPA fue eliminada, pero no se pudo guardar el evento de auditoría:", auditError?.message || auditError); }
        value = { ok: true, ...eliminado, mensaje: `Se eliminó únicamente la fila seleccionada: OPA ${eliminado.numeroOPA}, proyecto ${eliminado.proyecto}, marca ${eliminado.marca}.` };
        break;
      }
      case "getOPAImagesForRows": {
        const [sessionToken, targets] = args;
        const user = await getAuthenticatedUser(sessionToken, env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión para ver las fotos de producto." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        const requested = Array.isArray(targets) ? targets.slice(0, 100) : [];
        // Los adjuntos se leen desde la fila actual de SeaTable, igual que
        // el estado y el resto de datos que devuelve la búsqueda de una OPA.
        const allowedTables = new Set(await discoverTableNames(env));
        const imagenesPorFila = {};
        const normalizedTargets = [];
        const rowRequests = new Map();
        const freshRows = new Map();
        for (const target of requested) {
          const table = String(target?.hoja || "").trim();
          const rowId = String(target?.rowId || "").trim();
          const key = String(target?.key || "");
          const columnKey = String(target?.columnKey || "LF").toUpperCase() === "GE" ? "GE" : "LF";
          if (!key || !rowId || !allowedTables.has(table)) continue;
          const rowKey = `${table}\u001f${rowId}`;
          normalizedTargets.push({
            key, table, rowId, columnKey, rowKey,
            numeroOPA: String(target?.numeroOPA || ""), proyecto: String(target?.proyecto || ""),
            tipoProducto: String(target?.tipoProducto || ""), tipoProductoEspecifico: String(target?.tipoProductoEspecifico || ""),
            territorio: String(target?.territorio || ""), subOpa: String(target?.subOpa || ""), personaje: String(target?.personaje || ""),
          });
          if (!rowRequests.has(rowKey)) rowRequests.set(rowKey, { table, rowId });
        }
        const rowErrors = new Map();
        await mapWithConcurrency([...rowRequests.entries()], 6, async ([rowKey, item]) => {
          try {
            freshRows.set(rowKey, await getDashboardRow(env, item.table, item.rowId));
          } catch (error) {
            rowErrors.set(rowKey, String(error?.message || error || "No se pudo leer la fila actual en SeaTable."));
          }
        });
        const imageTasks = [];
        for (const target of normalizedTargets) {
          const row = freshRows.get(target.rowKey);
          if (!row) {
            imagenesPorFila[target.key] = null;
            continue;
          }
          const column = getDashboardColumnName(env, target.columnKey);
          const attachments = row[column] ?? row[target.columnKey];
          const normalized = target.columnKey === "GE" ? normalizeGuideValue(attachments).photos : normalizeImageAttachments(attachments);
          imagenesPorFila[target.key] = new Array(normalized.length);
          normalized.forEach((attachment, index) => imageTasks.push({ key: target.key, index, attachment }));
        }
        // Limitar solicitudes de enlaces temporales y no dejar que un ID obsoleto
        // invalide las fotos de las demás filas del lote.
        await mapWithConcurrency(imageTasks, 8, async (task) => {
          imagenesPorFila[task.key][task.index] = await makeImagePreview(env, task.attachment);
        });
        const erroresPorFila = {};
        for (const target of normalizedTargets) {
          const error = rowErrors.get(target.rowKey);
          if (error) erroresPorFila[target.key] = error;
        }
        value = { ok: true, imagenesPorFila, erroresPorFila };
        break;
      }
      case "editarCampoOPA": {
        const [sessionToken, table, rowId, fieldKey, rawValue] = args;
        const user = await getAuthenticatedUser(sessionToken, env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión para editar la OPA." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        if (user.permisos?.cambiar_estado === false) return Response.json({ ok: false, error: "No tienes permiso para editar OPAs." }, { status: 403, headers: { "Cache-Control": "no-store" } });
        const key = String(fieldKey || "");
        if (!EDITABLE_FIELDS.has(key)) return Response.json({ ok: false, error: "Este campo no se puede editar desde la búsqueda." }, { status: 400, headers: { "Cache-Control": "no-store" } });
        await assertEditableTable(env, table);
        let newValue;
        if (isDateField(key)) newValue = await formatDateForSeaTable(env, String(table), key, rawValue);
        else if (NUMERIC_FIELDS.has(key)) {
          const numericText = String(rawValue ?? "").trim();
          if (!numericText) newValue = "";
          else {
            const parsed = Number(numericText);
            if (!Number.isFinite(parsed) || parsed < 0) return Response.json({ ok: false, error: "Ingresa una cantidad válida, igual o mayor que cero." }, { status: 400, headers: { "Cache-Control": "no-store" } });
            newValue = parsed;
          }
        } else if (key === "SO") {
          try { newValue = normalizeSubOpa(rawValue); }
          catch (error) { return Response.json({ ok: false, error: error.message }, { status: 400, headers: { "Cache-Control": "no-store" } }); }
        } else newValue = String(rawValue ?? "").trim();
        const columnName = getDashboardColumnName(env, key);
        const oldRow = await getDashboardRow(env, String(table), String(rowId || ""));
        const oldValue = getRowValueForField(oldRow, columnName) ?? oldRow?.[key] ?? "";
        const updates = { [columnName]: newValue };
        if (key === "GE") {
          const columnType = await getDashboardColumnType(env, String(table), columnName);
          if (["image", "file"].includes(columnType)) return Response.json({ ok: false, error: "La columna de guía es de adjuntos. Usa el botón ‘Adjuntar foto’ para guardar imágenes; el enlace web no se puede guardar en esa columna." }, { status: 400, headers: { "Cache-Control": "no-store" } });
          if (["text", "long-text", "long text"].includes(columnType)) {
            const existing = normalizeGuideValue(getRowValueForField(oldRow, columnName) ?? oldRow.GE);
            updates[columnName] = JSON.stringify({ version: 1, link: newValue, photos: existing.photos });
          }
        }
        const stageIndex = /^F[1-8]$/.test(key) ? Number(key.slice(1)) - 1 : -1;
        let estadoActualizado = "";
        if (stageIndex >= 0 && newValue) {
          const statusColumn = getDashboardColumnName(env, "E");
          const currentRow = oldRow;
          const currentState = String(getRowValueForField(currentRow, statusColumn) || currentRow.E || "").trim();
          const statusStage = ESTADOS.findIndex((estado) => estado.toLocaleLowerCase() === currentState.toLocaleLowerCase());
          let furthestStage = statusStage >= 0 && statusStage < 8 ? statusStage : -1;
          for (let index = 0; index < 8; index++) {
            const dateKey = `F${index + 1}`;
            const dateValue = key === dateKey ? newValue : (getRowValueForField(currentRow, getDashboardColumnName(env, dateKey)) || currentRow[dateKey]);
            if (dateValue) furthestStage = Math.max(furthestStage, index);
          }
          // Las fechas anteriores completan el historial sin hacer retroceder el estado.
          // También repara estados ya retrocedidos mirando la etapa más avanzada con fecha.
          if (currentState.toLocaleLowerCase() !== "cancelado" && furthestStage > statusStage) {
            updates[statusColumn] = ESTADOS[furthestStage];
            estadoActualizado = ESTADOS[furthestStage];
          }
        }
        await updateDashboardRow(env, String(table), String(rowId || ""), updates, context);
        await scheduleBusinessAudit(context, env, { username: user.username, role: user.rol, action: "EDITAR_CAMPO", detail: { campo: columnName, valorAnterior: oldValue, valorNuevo: newValue, ...(estadoActualizado ? { estado: estadoActualizado } : {}) }, opa: String(args[5] || ""), table: String(table), row: String(rowId || "") });
        value = { ok: true, campo: columnName, valorNuevo: newValue, ...(key === "GE" ? { valorAlmacenado: updates[columnName] } : {}), ...(estadoActualizado ? { estado: estadoActualizado } : {}) };
        break;
      }
      case "cambiarEstadoOPA": {
        const p = args[0] || {};
        const user = await getAuthenticatedUser(p.token, env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión para actualizar la OPA." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        if (user.permisos?.cambiar_estado === false) return Response.json({ ok: false, error: "No tienes permiso para cambiar el estado de las OPAs." }, { status: 403, headers: { "Cache-Control": "no-store" } });
        const table = String(p.hoja || "");
        const rowId = String(p.rowId || "");
        const state = String(p.nuevoEstado || "").trim();
        if (!state || !ESTADOS.some((item) => item.toLocaleLowerCase() === state.toLocaleLowerCase())) {
          return Response.json({ ok: false, error: "Selecciona un estado válido." }, { status: 400, headers: { "Cache-Control": "no-store" } });
        }
        await assertEditableTable(env, table);
        let selectedRowId = rowId;
        let previousRow;
        try {
          previousRow = await getDashboardRow(env, table, selectedRowId);
        } catch (error) {
          if (!/HTTP 404/.test(String(error?.message || error))) throw error;
          // La búsqueda puede conservar una copia con un row_id que ya no
          // existe. Relee SeaTable solo ante ese 404 y recupera la fila si la
          // OPA y sus datos identificadores apuntan a un registro inequívoco.
          const freshRecords = await loadDashboardRecords(env, { forceRefresh: true, includeDuplicates: true });
          let candidates = freshRecords.filter((record) =>
            String(record.H || "").trim() === table &&
            String(record.O || "").trim() === String(p.numeroOPA || "").trim()
          );
          for (const [key, fieldValue] of [["P", p.proyecto], ["T", p.tipoProducto], ["TR", p.territorio], ["SO", p.subOpa], ["PJ", p.personaje]]) {
            if (String(fieldValue || "").trim()) {
              const normalizedValue = normalizeHeader(fieldValue);
              candidates = candidates.filter((record) => normalizeHeader(record[key]) === normalizedValue);
            }
          }
          if (candidates.length !== 1 || !String(candidates[0]?._id || "").trim()) {
            throw new Error(candidates.length
              ? `La fila de la OPA ${p.numeroOPA || ""} cambió y hay varias filas iguales en ${table}. Vuelve a buscarla y selecciona el registro correcto.`
              : `La fila seleccionada ya no existe en SeaTable. Vuelve a buscar la OPA ${p.numeroOPA || ""} y selecciona el registro actualizado.`);
          }
          previousRow = candidates[0];
          selectedRowId = String(previousRow._id);
        }
        const previousState = String(getRowValueForField(previousRow, getDashboardColumnName(env, "E")) || previousRow?.E || "");
        const updates = { [getDashboardColumnName(env, "E")]: state };
        const stageIndex = ESTADOS.findIndex((item) => item.toLocaleLowerCase() === state.toLocaleLowerCase());
        const stageKey = stageIndex >= 0 && stageIndex < 8 ? `F${stageIndex + 1}` : "";
        const fechaEscrita = stageKey && p.fechaElegida ? await formatDateForSeaTable(env, table, stageKey, p.fechaElegida) : "";
        if (fechaEscrita) updates[getDashboardColumnName(env, stageKey)] = fechaEscrita;
        await updateDashboardRow(env, table, selectedRowId, updates, context);
        let excelSyncWarning = "";
        try { await updateExcelIndexRecord(env, table, selectedRowId, { E: state, ...(stageKey && fechaEscrita ? { [stageKey]: fechaEscrita } : {}) }); }
        catch (error) { excelSyncWarning = `SeaTable guardó el cambio, pero el Excel no se actualizó: ${error.message}`; }
        await scheduleBusinessAudit(context, env, { username: user.username, role: user.rol, action: "CAMBIO_ESTADO", detail: { estadoAnterior: previousState, estado: state, fecha: p.fechaElegida || "" }, opa: String(p.numeroOPA || ""), table, row: selectedRowId });
        value = { ok: true, hoja: table, fila: selectedRowId, rowId: selectedRowId, estado: state, fechaCampo: stageKey && fechaEscrita ? stageKey : "", fechaEscrita, ...(excelSyncWarning ? { excelSyncWarning } : {}) };
        break;
      }
      case "crearRegistroOPA": {
        const p = args[0] || {};
        const user = await getAuthenticatedUser(p.token, env);
        if (!user) return Response.json({ ok: false, error: "Inicia sesión para agregar registros." }, { status: 401, headers: { "Cache-Control": "no-store" } });
        if (user.permisos?.cambiar_estado === false) return Response.json({ ok: false, error: "No tienes permiso para agregar registros. Contacta al administrador." }, { status: 403, headers: { "Cache-Control": "no-store" } });
        const table = String(p.hoja || "").trim();
        const tableNames = await discoverTableNames(env);
        if (!tableNames.includes(table)) return Response.json({ ok: false, error: "Selecciona una hoja válida de la base." }, { status: 400, headers: { "Cache-Control": "no-store" } });
        const allowed = ["O", "P", "T", "TE", "M", "TR", "PJ", "SO", "E", "F", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "FM", "PO", "B2B", "B2C", "D", "NP", "OBS", "MR", "ME", "GE"];
        const row = {};
        for (const key of allowed) {
          const raw = p.campos?.[key];
          if (raw == null || String(raw).trim() === "") continue;
          let value = String(raw).trim();
          if (isDateField(key)) value = await formatDateForSeaTable(env, table, key, value);
          if (key === "SO") {
            try { value = normalizeSubOpa(value); }
            catch (error) { return Response.json({ ok: false, error: error.message }, { status: 400, headers: { "Cache-Control": "no-store" } }); }
          }
          if (key === "MR" || key === "ME") {
            value = Number(value);
            if (!Number.isFinite(value) || value < 0) return Response.json({ ok: false, error: "Las cantidades de muestras deben ser números iguales o mayores que cero." }, { status: 400, headers: { "Cache-Control": "no-store" } });
          }
          if (key === "E" && !ESTADOS.some((item) => item.toLocaleLowerCase() === value.toLocaleLowerCase())) return Response.json({ ok: false, error: "Selecciona un estado válido." }, { status: 400, headers: { "Cache-Control": "no-store" } });
          row[getDashboardColumnName(env, key)] = value;
        }
        const numeroOPA = String(p.campos?.O || "").trim();
        if (!numeroOPA) return Response.json({ ok: false, error: "El número de OPA es obligatorio." }, { status: 400, headers: { "Cache-Control": "no-store" } });
        // El dashboard cuenta OPAs únicas; impide crear otra fila con el mismo
        // número en la misma hoja cuando el usuario reintenta un guardado.
        try {
          const existentes = await searchDashboardRecordsByOPA(env, numeroOPA);
          const duplicado = existentes.find((registro) =>
            String(registro.H || "").trim() === table &&
            String(registro.O || "").trim().toLocaleLowerCase() === numeroOPA.toLocaleLowerCase()
          );
          if (duplicado) {
            return Response.json({
              ok: false,
              error: `La OPA ${numeroOPA} ya existe en la hoja ${table}. Revisa el registro existente; el dashboard la cuenta una sola vez.`,
            }, { status: 409, headers: { "Cache-Control": "no-store" } });
          }
        } catch (error) {
          // Si la copia aún no existe durante un arranque frío, no bloquea un
          // registro legítimo. La validación principal continúa en SeaTable.
          console.warn("No se pudo comprobar duplicados de OPA en la copia local:", error?.message || error);
        }
        const statusColumn = getDashboardColumnName(env, "E");
        if (!row[statusColumn]) {
          const latestStage = ["F8", "F7", "F6", "F5", "F4", "F3", "F2", "F1"].find((key) => row[getDashboardColumnName(env, key)]);
          if (latestStage) row[statusColumn] = ESTADOS[Number(latestStage.slice(1)) - 1];
        }
        const result = await createDashboardRow(env, table, row, context);
        const rowId = String(result.row_id || result.rowId || result._id || result.id || result.inserted_row_id || result.row?.row_id || result.row?._id || result.row?.id || result.row_ids?.[0] || result.rows?.[0]?.row_id || result.rows?.[0]?._id || result.rows?.[0]?.id || result.inserted_rows?.[0]?.row_id || result.inserted_rows?.[0]?._id || result.inserted_rows?.[0]?.id || result.data?.row_id || result.data?.row_ids?.[0] || result.data?.rows?.[0]?.row_id || "");
        try {
          await scheduleBusinessAudit(context, env, { username: user.username, role: user.rol, action: "CREAR_REGISTRO_OPA", detail: { proyecto: p.campos.P || "", tipoProducto: p.campos.T || "", estado: row[statusColumn] || "", campos: Object.keys(row) }, opa: String(p.campos.O), table, row: rowId });
        } catch (auditError) {
          console.warn("No se pudo guardar la auditoría del nuevo registro:", auditError);
        }
        value = { ok: true, hoja: table, rowId, numeroOPA: String(p.campos.O), mensaje: "OPA guardada correctamente en SeaTable." };
        break;
      }
      default:
        return Response.json({ ok: false, error: `La función ${functionName} todavía debe migrarse antes de habilitarse.` }, { status: 501 });
    }
    return Response.json(value, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Error en /api/legacy:", error?.message || error);
    return Response.json({ ok: false, error: error.message || "Error procesando la solicitud." }, { status: 502 });
  }
}

async function scheduleBusinessAudit(context, env, event) {
  const task = recordBusinessAudit(env, event);
  if (typeof context?.waitUntil === "function") {
    context.waitUntil(task);
    return;
  }
  await task;
}

async function assertEditableTable(env, tableName) {
  const names = await discoverTableNames(env);
  if (!names.some((name) => name === tableName)) throw new Error("La hoja seleccionada no pertenece a las tablas de datos del dashboard.");
}

function isDateField(key) {
  return key === "F" || key === "FM" || /^F[1-8]$/.test(key);
}

function getRowValueForField(row, configuredName) {
  const target = normalizeHeader(configuredName);
  const actualKey = Object.keys(row || {}).find((key) => normalizeHeader(key) === target);
  return actualKey ? row[actualKey] : undefined;
}

function normalizeHeader(value) {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function normalizeInputDate(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  let year, month, day;
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [, year, month, day] = match;
  else {
    match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (!match) throw new Error("Ingresa la fecha en formato AAAA-MM-DD.");
    [, day, month, year] = match;
  }
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) {
    throw new Error("La fecha ingresada no es válida.");
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

async function formatDateForSeaTable(env, table, key, value) {
  const iso = normalizeInputDate(value);
  if (!iso) return "";
  const columnName = getDashboardColumnName(env, key);
  const columnType = String(await getDashboardColumnType(env, table, columnName)).toLowerCase().replace(/[\s_-]/g, "");
  // Las columnas de fecha nativas deben recibir ISO; las columnas de texto
  // guardan DD/MM/AAAA para que las fechas nuevas no queden mezcladas con ISO.
  if (columnType === "date" || columnType === "datetime") return iso;
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

function latestDate(r) {
  return [r.F8, r.F7, r.F6, r.F5, r.F4, r.F3, r.F2, r.F1, r.F, r.FM].filter(Boolean).sort().at(-1) || "";
}

function normalizeImageAttachments(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value];
  const text = String(value || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch (_) {}
  return text.split(/[\r\n]+/).map((item) => item.trim()).filter(Boolean);
}

function normalizeGuideValue(value) {
  if (Array.isArray(value)) return { link: "", photos: value };
  if (value && typeof value === "object") return { link: String(value.link || value.enlace || ""), photos: normalizeImageAttachments(value.photos || value.fotos || value.attachments || []) };
  const text = String(value || "").trim();
  if (!text) return { link: "", photos: [] };
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return { link: "", photos: parsed };
    if (parsed && typeof parsed === "object") return { link: String(parsed.link || parsed.enlace || ""), photos: normalizeImageAttachments(parsed.photos || parsed.fotos || parsed.attachments || []) };
  } catch (_) {}
  if (/^https?:\/\//i.test(text)) return { link: text, photos: [] };
  const photos = normalizeImageAttachments(text);
  return photos.length ? { link: "", photos } : { link: text, photos: [] };
}

function normalizeSubOpa(value) {
  const emptyValues = new Set(["N/A", "NA", "N.A.", "-", "SIN REGISTRAR", "NINGUNO", "NINGUNA"]);
  const entries = [...new Set(String(value ?? "").split(/[,;|\n\r]+/).map((item) => item.trim()).filter((item) => item && !emptyValues.has(item.toUpperCase())))];
  if (entries.length > 10) throw new Error("Puedes asociar máximo 10 sub-OPAs al mismo número de OPA.");
  return entries.join(" | ");
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      output[index] = await mapper(items[index], index);
    }
  }));
  return output;
}

async function makeImagePreview(env, attachment) {
  const original = typeof attachment === "string" ? attachment : String(attachment?.url || attachment?.path || "");
  const name = String(attachment?.name || original.split("/").pop() || "Imagen");
  if (/^https?:\/\//i.test(original)) return { name, url: original, attachmentKey: original };
  const match = original.match(/\/(images|files)\/([0-9]{4}-[0-9]{2})\/([^/?#]+)/i);
  if (!match) return { name, url: "", attachmentKey: original };
  const path = `/${match[1].toLowerCase()}/${match[2]}/${match[3]}`;
  try { return { name, url: await getDashboardFileDownloadLink(env, path), attachmentKey: original }; }
  catch (_) { return { name, url: "", attachmentKey: original }; }
}

function buildAnalysis(records) {
  const states = new Map();
  const projects = new Map();
  const days = new Map();
  for (const r of records) {
    const state = String(r.E || "Sin estado");
    const project = String(r.P || "Sin proyecto");
    states.set(state, (states.get(state) || 0) + 1);
    const projectInfo = projects.get(project) || { total: 0, completados: 0 };
    projectInfo.total++;
    if (/aprobado|cerrado|final/i.test(state)) projectInfo.completados++;
    projects.set(project, projectInfo);
    const date = latestDate(r);
    if (date) {
      const d = days.get(date) || { fecha: date, total: 0, estados: {} };
      d.total++;
      d.estados[state] = (d.estados[state] || 0) + 1;
      days.set(date, d);
    }
  }
  const porEstado = [...states].map(([estado, valor]) => ({ estado, valor, porcentaje: records.length ? Math.round(valor / records.length * 1000) / 10 : 0 }));
  const porDia = [...days.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
  const porProyecto = [...projects].map(([proyecto, x]) => ({ proyecto, total: x.total, completados: x.completados, avance: x.total ? Math.round(x.completados / x.total * 1000) / 10 : 0 })).sort((a, b) => b.total - a.total).slice(0, 20);
  return { ok: true, totalGeneral: records.length, resumenRapido: buildSummary(records), porEstado, porDia, ultimos14Dias: porDia.slice(-14), porProyecto };
}

function buildSummary(records) {
  const unique = (key) => new Set(records.map((r) => String(r[key] || "").trim()).filter(Boolean)).size;
  const estadosCount = {};
  let conFecha = 0, muestrasRecibidas = 0, muestrasEnviadas = 0;
  for (const r of records) {
    const state = String(r.E || "Sin estado");
    estadosCount[state] = (estadosCount[state] || 0) + 1;
    if (r.F) conFecha++;
    muestrasRecibidas += Number(r.MR) || 0;
    muestrasEnviadas += Number(r.ME) || 0;
  }
  return {
    totalRegistros: records.length,
    opasUnicas: unique("O"),
    proyectos: unique("P"),
    marcas: unique("M"),
    territorios: unique("TR"),
    conFecha,
    muestrasRecibidas,
    muestrasEnviadas,
    estadosCount,
  };
}

function fastEtag(records, updatedAt = Date.now()) {
  // La versión de la copia se fija al terminar cada lectura de SeaTable.
  // Recalcular un hash recorriendo todas las filas en cada sondeo de 15 s
  // agotaba el límite de CPU de Cloudflare y terminaba en HTTP 503.
  return `snapshot-v3-${records.length}-${Number(updatedAt) || Date.now()}`;
}

function recordsForBrowser(records) {
  // Las rutas de imágenes ya consultan los adjuntos bajo demanda. Evita enviar
  // miles de rutas de archivos en cada carga y guardarlas en el navegador.
  return records.map((record) => {
    const projected = { ...record, _hasLF: hasAttachment(record.LF), _hasGE: hasAttachment(record.GE) };
    delete projected.LF;
    delete projected.GE;
    return projected;
  });
}

function hasAttachment(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  const text = String(value || "").trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && typeof parsed === "object") {
      const attachments = parsed.photos || parsed.fotos || parsed.attachments || parsed.archivos;
      if (Array.isArray(attachments)) return attachments.length > 0 || Boolean(parsed.link || parsed.enlace);
      if (parsed.link || parsed.enlace) return true;
      return Object.keys(parsed).length > 0;
    }
  } catch (_) {}
  return true;
}


