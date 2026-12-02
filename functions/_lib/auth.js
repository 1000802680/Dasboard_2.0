const USERS_TABLE = "USUARIOS";
const AUDIT_TABLE = "HISTORIAL_AUDITORIA";
const USER_COLUMNS = [
  "ID_USUARIO", "USERNAME", "NOMBRE_COMPLETO", "ROL", "HASH_PWD", "SALT",
  "FECHA_REGISTRO_ISO", "ULTIMO_ACCESO_ISO", "CORREO", "PERMISOS_JSON",
];
const AUDIT_COLUMNS = [
  "TIMESTAMP_ISO", "FECHA_HORA_LOCAL", "USERNAME", "ROL", "TIPO_ACCION",
  "DETALLE_JSON", "OPA_AFECTADA", "HOJA_AFECTADA", "FILA_AFECTADA",
];
const DEFAULT_PERMISSIONS = {
  ver_dashboard: true,
  ver_analisis: true,
  ver_busqueda: true,
  cambiar_estado: false,
  panel_admin: false,
};
// Web Crypto in some Cloudflare/browser runtimes rejects PBKDF2 counts >100k.
// Keep password derivation at the highest broadly compatible limit.
const ITERATIONS = 100_000;
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const AUTH_USER_CACHE_TTL_MS = 20_000;
const AUTH_USERS_ROWS_CACHE_TTL_MS = 15_000;

async function fetchWithTimeout(url, options = {}, timeoutMs = 8_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: options.signal || controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`SeaTable no respondió en ${Math.round(timeoutMs / 1000)} segundos.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function authConfig(env) {
  // Por defecto, los usuarios viven en la misma base del dashboard y pueden
  // usar el token existente. Un token de autenticación separado sigue siendo
  // opcional para instalaciones que quieran aislar credenciales.
  const apiToken = env.SEATABLE_AUTH_API_TOKEN || env.SEATABLE_API_TOKEN;
  const missing = ["SEATABLE_SERVER_URL", "SEATABLE_BASE_UUID", "AUTH_SESSION_SECRET"]
    .filter((key) => !env[key]);
  if (!apiToken) missing.push("SEATABLE_API_TOKEN");
  if (missing.length) throw new Error(`Falta configurar autenticación: ${missing.join(", ")}.`);
  return {
    server: env.SEATABLE_SERVER_URL.replace(/\/$/, ""),
    base: encodeURIComponent(env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID),
    token: apiToken,
  };
}

async function getAuthBaseToken(env) {
  const cfg = authConfig(env);
  const now = Date.now();
  const shared = globalThis.__seatableToken;
  const authBase = env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID;
  const sameDashboardBase = authBase === env.SEATABLE_BASE_UUID;
  if (sameDashboardBase && shared?.key === cfg.token && shared.expiresAt > now + 60_000) {
    globalThis.__authBaseToken = { key: cfg.token, value: shared.value, expiresAt: shared.expiresAt };
    return shared.value;
  }
  const cache = globalThis.__authBaseToken;
  if (cache?.key === cfg.token && cache.expiresAt > now + 60_000) return cache.value;
  const response = await fetchWithTimeout(`${cfg.server}/api/v2.1/dtable/app-access-token/`, {
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) throw new Error(`SeaTable rechazó el token de autenticación (HTTP ${response.status}).`);
  const expiresAt = Date.now() + 2 * 24 * 60 * 60 * 1000;
  globalThis.__authBaseToken = { key: cfg.token, value: body.access_token, expiresAt };
  // El token de autenticación y el del dashboard son el mismo cuando ambos
  // usan el token de la misma base. Compártelo dentro del isolate para evitar
  // una segunda ida a SeaTable al buscar una OPA justo después del login.
  if (sameDashboardBase) globalThis.__seatableToken = { key: cfg.token, value: body.access_token, workspaceId: "", expiresAt };
  return body.access_token;
}

async function requestTable(env, table, { method = "GET", start = 0, rows, updates, rowIds } = {}) {
  const cfg = authConfig(env);
  const token = await getAuthBaseToken(env);
  const url = new URL(`${cfg.server}/api-gateway/api/v2/dtables/${cfg.base}/rows/`);
  url.searchParams.set("table_name", table);
  if (method === "GET") {
    url.searchParams.set("start", String(start));
    url.searchParams.set("limit", "1000");
    url.searchParams.set("convert_keys", "true");
  }
  let response;
  let retryAfterSeconds = 0;
  for (let attempt = 0; ; attempt++) {
    response = await fetchWithTimeout(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(method === "GET" ? {} : { "Content-Type": "application/json" }) },
      ...(method === "GET" ? {} : { body: JSON.stringify(method === "POST" ? { table_name: table, rows } : method === "DELETE" ? { table_name: table, row_ids: rowIds } : { table_name: table, updates }) }),
    });
    // Reintento corto solo para lecturas: repetir escrituras tras un 429 puede
    // duplicar registros y empeorar el límite de solicitudes.
    if (method !== "GET" || response.status !== 429 || attempt >= 1) break;
    const retryAfterHeader = response.headers.get("Retry-After");
    const retryAfterNumber = Number(retryAfterHeader);
    retryAfterSeconds = Number.isFinite(retryAfterNumber) && retryAfterNumber > 0
      ? retryAfterNumber
      : (retryAfterHeader && Number.isNaN(retryAfterNumber)
        ? Math.max(0, (Date.parse(retryAfterHeader) - Date.now()) / 1000)
        : 0);
    // Respeta Retry-After cuando es corto. Si SeaTable pide esperar más,
    // no reintentamos antes de tiempo: devolvemos el 429 y evitamos agravar
    // la saturación con una ráfaga de reintentos sincronizados.
    if (retryAfterSeconds > 8) break;
    const delayMs = retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds * 1000) + Math.floor(Math.random() * 250)
      : 1_000 + Math.floor(Math.random() * 750);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(body.error_msg || body.error || body.detail || body.message || "").trim().slice(0, 240);
    const reason = detail ? ` Detalle de SeaTable: ${detail}` : "";
    if (response.status === 429) {
      const waitHint = retryAfterSeconds > 0 ? ` SeaTable indicó esperar ${Math.ceil(retryAfterSeconds)} s.` : " Espera unos segundos antes de volver a intentar.";
      throw new Error(`SeaTable está limitando las solicitudes de la tabla ${table} (HTTP 429). Esto no indica que el token esté desconectado; la API está aplicando un límite temporal.${waitHint}${reason}`);
    }
    throw new Error(`No se pudo acceder a la tabla ${table} (HTTP ${response.status}). Verifica que el UUID y el token correspondan a la misma base, que la tabla exista y que el token tenga permiso de lectura y escritura.${reason}`);
  }
  // Guardar la hora del último acceso no cambia credenciales ni permisos. Si
  // invalidamos la caché por esa escritura, cada login vacía la copia que
  // acaba de leer y los siguientes usuarios vuelven a consultar SeaTable.
  // Solo invalidamos cuando cambia información que afecta autenticación.
  if (table === USERS_TABLE && (method === "DELETE" || changesAuthenticationData(method, updates))) {
    invalidateAuthUsersRowsCache(env);
  }
  return body;
}

function changesAuthenticationData(method, updates) {
  if (method === "POST") return true;
  if (method !== "PUT" || !Array.isArray(updates)) return false;
  const authFields = new Set(["ID_USUARIO", "USERNAME", "HASH_PWD", "SALT", "ROL", "PERMISOS_JSON"]);
  return updates.some((update) => Object.keys(update?.row || {}).some((field) => authFields.has(field)));
}

async function allRows(env, table) {
  const result = [];
  for (let start = 0; ; start += 1000) {
    const body = await requestTable(env, table, { start });
    const rows = Array.isArray(body) ? body : (body.rows || body.results || []);
    result.push(...rows);
    if (rows.length < 1000) return result;
    if (result.length >= 20_000) throw new Error(`La tabla ${table} supera el límite de seguridad de 20.000 filas.`);
  }
}

function authUsersRowsCacheKey(env) {
  return `${env.SEATABLE_SERVER_URL || ""}|${env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID || ""}`;
}

function invalidateAuthUsersRowsCache(env) {
  const key = authUsersRowsCacheKey(env);
  globalThis.__dashboardAuthUsersRowsCache?.delete(key);
  const userPrefix = `${env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID || ""}|`;
  const userCache = globalThis.__dashboardAuthUserCache;
  if (userCache) {
    for (const cachedUserKey of userCache.keys()) {
      if (cachedUserKey.startsWith(userPrefix)) userCache.delete(cachedUserKey);
    }
  }
}

async function authUsersRows(env) {
  const key = authUsersRowsCacheKey(env);
  const now = Date.now();
  const cache = globalThis.__dashboardAuthUsersRowsCache || (globalThis.__dashboardAuthUsersRowsCache = new Map());
  const cached = cache.get(key);
  if (cached?.expiresAt > now) return cached.rows;
  // Nunca compartas una promesa de fetch entre solicitudes de Workers: una
  // promesa ligada al ciclo de vida de otra solicitud puede fallar al resolver.
  // Se comparte solo el resultado ya resuelto; solicitudes simultáneas hacen
  // su lectura y luego reutilizan la caché normal.
  const rows = await allRows(env, USERS_TABLE);
  cache.set(key, { rows, expiresAt: Date.now() + AUTH_USERS_ROWS_CACHE_TTL_MS });
  return rows;
}

function normalizeUser(row) {
  const permissions = parsePermissions(row.PERMISOS_JSON, row.ROL);
  return {
    id: String(row.ID_USUARIO || row._id || ""),
    rowId: String(row._id || ""),
    username: String(row.USERNAME || "").trim(),
    nombreCompleto: String(row.NOMBRE_COMPLETO || ""),
    rol: String(row.ROL || "USUARIO").toUpperCase(),
    hashPwd: String(row.HASH_PWD || ""),
    salt: String(row.SALT || ""),
    fechaRegistro: String(row.FECHA_REGISTRO_ISO || ""),
    ultimoAcceso: String(row.ULTIMO_ACCESO_ISO || ""),
    correo: String(row.CORREO || ""),
    permisos: permissions,
  };
}

function parsePermissions(raw, role) {
  const defaults = { ...DEFAULT_PERMISSIONS, panel_admin: String(role || "").toUpperCase() === "ADMINISTRADOR", aprobado: true, sessionVersion: 0 };
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
    return {
      ...Object.fromEntries(Object.keys(defaults).map((key) => [key, typeof obj?.[key] === "boolean" ? obj[key] : defaults[key]])),
      asignaciones: normalizeAssignments(obj?.asignaciones),
      empresa: ["Primavera", "Conceptos Gráficos"].includes(String(obj?.empresa || "")) ? String(obj.empresa) : "",
      aprobado: obj?.aprobado !== false,
      sessionVersion: Number.isSafeInteger(Number(obj?.sessionVersion)) && Number(obj?.sessionVersion) >= 0 ? Number(obj.sessionVersion) : 0,
    };
  } catch { return defaults; }
}

function normalizeAssignments(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    tipo: String(item?.tipo || "").toUpperCase(),
    valor: String(item?.valor || "").trim(),
  })).filter((item) => ["OPA", "PROYECTO", "MARCA"].includes(item.tipo) && item.valor).slice(0, 200);
}

async function findUser(env, username) {
  const target = String(username || "").trim().toLocaleLowerCase();
  if (!target) return null;
  const rows = await authUsersRows(env);
  const row = rows.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
  return row ? normalizeUser(row) : null;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(text) {
  const padded = String(text).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

async function hmac(value, env) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.AUTH_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

async function makeSession(user, env) {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ sub: user.id, pwdv: user.salt, sv: Number(user.permisos?.sessionVersion || 0), iat: Date.now(), exp: Date.now() + SESSION_LIFETIME_MS })));
  const signature = toBase64Url(await hmac(payload, env));
  return `${payload}.${signature}`;
}

async function authenticatedUser(token, env) {
  authConfig(env);
  if (!token || !env.AUTH_SESSION_SECRET) return null;
  const [payloadPart, signaturePart, extra] = String(token).split(".");
  if (!payloadPart || !signaturePart || extra) return null;
  const expected = await hmac(payloadPart, env);
  let received;
  try { received = fromBase64Url(signaturePart); } catch { return null; }
  if (expected.length !== received.length || expected.some((byte, i) => byte !== received[i])) return null;
  let claims;
  try { claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadPart))); } catch { return null; }
  if (!claims.sub || !claims.pwdv || !Number.isFinite(claims.exp) || claims.exp <= Date.now()) return null;
  const cacheKey = `${env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID || ""}|${claims.sub}`;
  const now = Date.now();
  const userCache = globalThis.__dashboardAuthUserCache || (globalThis.__dashboardAuthUserCache = new Map());
  const cachedUser = userCache.get(cacheKey);
  if (cachedUser && cachedUser.expiresAt > now) {
    return cachedUser.user.permisos?.aprobado === false || claims.pwdv !== cachedUser.user.salt || Number(claims.sv || 0) !== Number(cachedUser.user.permisos?.sessionVersion || 0) ? null : cachedUser.user;
  }
  const rows = await authUsersRows(env);
  const row = rows.find((item) => String(item.ID_USUARIO || item._id || "") === String(claims.sub));
  if (!row) return null;
  const user = normalizeUser(row);
  if (user.permisos?.aprobado === false || claims.pwdv !== user.salt || Number(claims.sv || 0) !== Number(user.permisos?.sessionVersion || 0)) return null;
  userCache.set(cacheKey, { user, expiresAt: now + AUTH_USER_CACHE_TTL_MS });
  if (userCache.size > 500) {
    for (const [key, entry] of userCache) {
      if (entry.expiresAt <= now) userCache.delete(key);
      if (userCache.size <= 400) break;
    }
  }
  return user;
}

async function passwordDigest(hashPwd, salt, iterations = ITERATIONS) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(hashPwd)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations, hash: "SHA-256" }, material, 256);
  return toBase64Url(new Uint8Array(bits));
}

function safeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

async function addAudit(env, { username, role, action, detail = {}, opa = "", table = "", row = "" }) {
  const now = new Date();
  const record = {
    TIMESTAMP_ISO: now.toISOString(),
    FECHA_HORA_LOCAL: now.toLocaleString("es-CO", { timeZone: "America/Bogota" }),
    USERNAME: username || "ANONIMO",
    ROL: role || "USUARIO",
    TIPO_ACCION: action,
    DETALLE_JSON: JSON.stringify(detail),
    OPA_AFECTADA: opa,
    HOJA_AFECTADA: table,
    FILA_AFECTADA: row,
  };
  try { await requestTable(env, AUDIT_TABLE, { method: "POST", rows: [record] }); } catch (error) { console.error("No se pudo escribir auditoría:", error.message); }
}

export async function recordBusinessAudit(env, { username, role, action, detail = {}, opa = "", table = "", row = "" }) {
  await addAudit(env, { username, role, action, detail, opa, table, row });
}

function publicUser(user) {
  const lastActivity = Date.parse(String(user.ultimoAcceso || "")) || 0;
  const elapsed = Date.now() - lastActivity;
  const enLinea = lastActivity > 0 && elapsed >= 0 && elapsed <= 150_000;
  return {
    id: user.id, username: user.username, nombreCompleto: user.nombreCompleto,
    rol: user.rol, correo: user.correo, fechaRegistro: user.fechaRegistro,
    ultimoAcceso: user.ultimoAcceso, permisos: user.permisos,
    accesoAprobado: user.permisos?.aprobado !== false,
    enLinea,
    empresa: user.permisos.empresa || "",
  };
}

export async function getAuthenticatedUser(token, env) {
  try { return await authenticatedUser(token, env); } catch { return null; }
}

export async function handleAuthRequest(functionName, args, env) {
  authConfig(env);
  switch (functionName) {
    case "authSetupStatus": {
      const currentUsers = await authUsersRows(env);
      return { ok: true, requierePrimerAdministrador: !currentUsers.some((row) => String(row.ROL || "").toUpperCase() === "ADMINISTRADOR") };
    }
    case "registerUser": {
      const p = args[0] || {};
      const username = String(p.username || "").trim();
      const nombreCompleto = String(p.nombreCompleto || "").trim();
      const correo = String(p.correo || "").trim();
      const passwordInput = String(p.hashPwd || "");
      if (username.length < 3 || username.length > 80 || nombreCompleto.length < 2 || nombreCompleto.length > 160 || !correo || correo.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo) || !passwordInput) return { ok: false, error: "Completa usuario, nombre completo, correo válido y contraseña. Todos son obligatorios." };
      if (passwordInput.length < 20) return { ok: false, error: "Contraseña inválida. Intenta nuevamente." };
      if (String(p.confirmHashPwd || "") !== passwordInput) return { ok: false, error: "La confirmación de contraseña no coincide." };
      if (await findUser(env, username)) return { ok: false, error: "Ese usuario ya existe." };
      const currentUsers = await authUsersRows(env);
      const adminExists = currentUsers.some((row) => String(row.ROL || "").toUpperCase() === "ADMINISTRADOR");
      let role = "USUARIO";
      if (!adminExists) {
        if (!env.AUTH_BOOTSTRAP_KEY || !safeEqual(p.bootstrapKey || "", env.AUTH_BOOTSTRAP_KEY)) {
          return { ok: false, error: "Para crear el primer administrador, ingresa la clave inicial configurada en Cloudflare." };
        }
        role = "ADMINISTRADOR";
      }
      const saltBytes = crypto.getRandomValues(new Uint8Array(18));
      const salt = toBase64Url(saltBytes);
      const hash = await passwordDigest(passwordInput, salt);
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const empresa = String(p.empresa || "");
      if (!empresa || !["Primavera", "Conceptos Gráficos"].includes(empresa)) return { ok: false, error: "Selecciona una empresa válida." };
      const permissions = { ...DEFAULT_PERMISSIONS, cambiar_estado: role === "ADMINISTRADOR", panel_admin: role === "ADMINISTRADOR", empresa, aprobado: role === "ADMINISTRADOR" };
      await requestTable(env, USERS_TABLE, { method: "POST", rows: [{
        ID_USUARIO: id, USERNAME: username, NOMBRE_COMPLETO: nombreCompleto,
        ROL: role, HASH_PWD: `pbkdf2-sha256:${ITERATIONS}:${hash}`, SALT: salt,
        FECHA_REGISTRO_ISO: now, ULTIMO_ACCESO_ISO: "", CORREO: correo,
        PERMISOS_JSON: JSON.stringify(permissions),
      }] });
      await addAudit(env, { username, role, action: role === "ADMINISTRADOR" ? "REGISTRO_USUARIO" : "SOLICITUD_CUENTA" });
      return { ok: true, rol: role, username, nombreCompleto, permisos: permissions, esPrimerUsuario: role === "ADMINISTRADOR", aprobacionPendiente: role !== "ADMINISTRADOR", mensaje: role === "ADMINISTRADOR" ? "Cuenta administradora creada." : "Solicitud de cuenta creada. Está pendiente de aprobación del administrador." };
    }
    case "loginUser": {
      const p = args[0] || {};
      const username = String(p.username || "").trim();
      const user = await findUser(env, username);
      if (!user || !user.salt || !user.hashPwd) {
        await addAudit(env, { username, action: "LOGIN_FALLIDO", detail: { motivo: "credenciales_invalidas" } });
        return { ok: false, error: "Credenciales incorrectas." };
      }
      const match = user.hashPwd.match(/^pbkdf2-sha256:(\d+):(.+)$/);
      const check = await passwordDigest(p.hashPwd || "", user.salt, match ? Number(match[1]) : ITERATIONS);
      if (!match || !safeEqual(check, match[2])) {
        await addAudit(env, { username: user.username, role: user.rol, action: "LOGIN_FALLIDO", detail: { motivo: "credenciales_invalidas" } });
        return { ok: false, error: "Credenciales incorrectas." };
      }
      if (user.permisos?.aprobado === false) return { ok: false, error: "Tu cuenta está pendiente de aprobación del administrador. Intenta de nuevo cuando te confirmen el acceso." };
      const token = await makeSession(user, env);
      const updatedAt = new Date().toISOString();
      // El inicio de sesión ya fue validado. Si SeaTable limita solo la
      // actualización estadística de último acceso, no bloqueamos el ingreso.
      try {
        await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: user.rowId, row: { ULTIMO_ACCESO_ISO: updatedAt } }] });
      } catch (error) { console.warn("No se pudo actualizar el último acceso:", error.message); }
      await addAudit(env, { username: user.username, role: user.rol, action: "LOGIN_OK" });
      return { ok: true, token, username: user.username, nombreCompleto: user.nombreCompleto, rol: user.rol, correo: user.correo, permisos: user.permisos };
    }
    case "getCurrentUser": {
      const user = await authenticatedUser(args[0], env);
      return user ? { ok: true, logueado: true, ...publicUser(user), token: args[0] } : { ok: false, logueado: false, mensaje: "Sesión inválida o vencida." };
    }
    case "logoutUser":
      return { ok: true };
    case "heartbeatPresence": {
      const user = await authenticatedUser(args[0], env);
      if (!user) return { ok: false, error: "La sesión expiró. Inicia sesión de nuevo." };
      const updatedAt = new Date().toISOString();
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: user.rowId, row: { ULTIMO_ACCESO_ISO: updatedAt } }] });
      user.ultimoAcceso = updatedAt;
      const cacheKey = `${env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID || ""}|${user.id}`;
      const cached = globalThis.__dashboardAuthUserCache?.get(cacheKey);
      if (cached?.user) cached.user.ultimoAcceso = updatedAt;
      return { ok: true, username: user.username, ultimoAcceso: updatedAt };
    }
    case "adminListarUsuarios":
    case "adminListarPermisos": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const users = (await authUsersRows(env)).map(normalizeUser).filter((user) => user.username);
      return { ok: true, listado: users.map(publicUser) };
    }
    case "adminGuardarPermisos": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      const users = await authUsersRows(env);
      const row = users.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "Usuario no encontrado." };
      const role = String(row.ROL || "USUARIO").toUpperCase();
      const defaults = { ...DEFAULT_PERMISSIONS, panel_admin: role === "ADMINISTRADOR", cambiar_estado: role === "ADMINISTRADOR" };
      const input = args[2] && typeof args[2] === "object" ? args[2] : {};
      const permissions = {
        ...Object.fromEntries(Object.keys(defaults).map((key) => [key, typeof input[key] === "boolean" ? input[key] : defaults[key]])),
        asignaciones: normalizeAssignments(parsePermissions(row.PERMISOS_JSON, role).asignaciones),
        empresa: parsePermissions(row.PERMISOS_JSON, role).empresa,
        aprobado: parsePermissions(row.PERMISOS_JSON, role).aprobado,
        sessionVersion: parsePermissions(row.PERMISOS_JSON, role).sessionVersion,
      };
      if (role === "ADMINISTRADOR") permissions.panel_admin = true;
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: row._id, row: { PERMISOS_JSON: JSON.stringify(permissions) } }] });
      await addAudit(env, { username: admin.username, role: admin.rol, action: "CAMBIO_PERMISOS", detail: { usuario_objetivo: row.USERNAME, permisos: permissions } });
      return { ok: true, username: row.USERNAME, permisos: permissions };
    }
    case "adminAprobarCuenta": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      const users = await authUsersRows(env);
      const row = users.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "La solicitud de cuenta ya no existe." };
      if (!row._id) return { ok: false, error: "SeaTable no devolvió el identificador de la cuenta." };
      const role = String(row.ROL || "USUARIO").toUpperCase();
      if (role === "ADMINISTRADOR") return { ok: false, error: "La cuenta administradora inicial no requiere aprobación." };
      const permissions = parsePermissions(row.PERMISOS_JSON, role);
      if (permissions.aprobado) return { ok: true, username: String(row.USERNAME), mensaje: `La cuenta @${row.USERNAME} ya estaba aprobada.` };
      permissions.aprobado = true;
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: row._id, row: { PERMISOS_JSON: JSON.stringify(permissions) } }] });
      invalidateAuthUsersRowsCache(env);
      await addAudit(env, { username: admin.username, role: admin.rol, action: "APROBAR_CUENTA", detail: { usuario_objetivo: row.USERNAME } });
      return { ok: true, username: String(row.USERNAME), mensaje: `Cuenta @${row.USERNAME} aprobada. Ya puede iniciar sesión.` };
    }
    case "adminEliminarCuenta": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      const users = await authUsersRows(env);
      const row = users.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "La cuenta ya no existe." };
      if (target === String(admin.username || "").trim().toLocaleLowerCase()) return { ok: false, error: "No puedes eliminar tu propia cuenta de administrador." };
      const adminRows = users.filter((item) => String(item.ROL || "").toUpperCase() === "ADMINISTRADOR");
      if (String(row.ROL || "").toUpperCase() === "ADMINISTRADOR" && adminRows.length <= 1) {
        return { ok: false, error: "No se puede eliminar la única cuenta de administrador." };
      }
      if (!row._id) return { ok: false, error: "SeaTable no devolvió el identificador de la cuenta." };
      await requestTable(env, USERS_TABLE, { method: "DELETE", rowIds: [String(row._id)] });
      invalidateAuthUsersRowsCache(env);
      await addAudit(env, { username: admin.username, role: admin.rol, action: "ELIMINAR_CUENTA", detail: { usuario_objetivo: row.USERNAME, rol_eliminado: row.ROL } });
      return { ok: true, username: String(row.USERNAME), mensaje: `La cuenta @${row.USERNAME} fue eliminada.` };
    }
    case "adminCerrarSesionUsuario": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      if (!target) return { ok: false, error: "Selecciona una cuenta válida." };
      if (target === String(admin.username || "").trim().toLocaleLowerCase()) return { ok: false, error: "No puedes cerrar tu propia sesión desde esta acción." };
      const users = await authUsersRows(env);
      const row = users.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "La cuenta ya no existe." };
      if (!row._id) return { ok: false, error: "SeaTable no devolvió el identificador de la cuenta." };
      const role = String(row.ROL || "USUARIO").toUpperCase();
      const permissions = parsePermissions(row.PERMISOS_JSON, role);
      permissions.sessionVersion = Number(permissions.sessionVersion || 0) + 1;
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: row._id, row: { PERMISOS_JSON: JSON.stringify(permissions) } }] });
      invalidateAuthUsersRowsCache(env);
      await addAudit(env, { username: admin.username, role: admin.rol, action: "CERRAR_SESION_USUARIO", detail: { usuario_objetivo: row.USERNAME } });
      return { ok: true, username: String(row.USERNAME), mensaje: `La sesión de @${row.USERNAME} se cerró. Se le pedirá iniciar sesión de nuevo.` };
    }
    case "adminRestablecerContrasena": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      const passwordInput = String(args[2] || "");
      if (passwordInput.length < 20) return { ok: false, error: "La contraseña temporal no es válida; vuelve a escribirla." };
      const rows = await authUsersRows(env);
      const row = rows.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "Usuario no encontrado." };
      const salt = toBase64Url(crypto.getRandomValues(new Uint8Array(18)));
      const hash = await passwordDigest(passwordInput, salt);
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: row._id, row: { HASH_PWD: `pbkdf2-sha256:${ITERATIONS}:${hash}`, SALT: salt } }] });
      const cacheKey = `${env.SEATABLE_AUTH_BASE_UUID || env.SEATABLE_BASE_UUID || ""}|${row.ID_USUARIO || row._id}`;
      globalThis.__dashboardAuthUserCache?.delete(cacheKey);
      await addAudit(env, { username: admin.username, role: admin.rol, action: "RESTABLECER_CONTRASENA", detail: { usuario_objetivo: row.USERNAME } });
      return { ok: true, username: row.USERNAME, mensaje: "Contraseña restablecida. La persona deberá iniciar sesión con la nueva contraseña." };
    }
    case "obtenerMisActividades": {
      const user = await authenticatedUser(args[0], env);
      if (!user) return { ok: false, error: "Inicia sesión para ver tus actividades." };
      return { ok: true, username: user.username, asignaciones: normalizeAssignments(user.permisos.asignaciones) };
    }
    case "adminGuardarActividadesUsuario": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const target = String(args[1] || "").trim().toLocaleLowerCase();
      const users = await authUsersRows(env);
      const row = users.find((item) => String(item.USERNAME || "").trim().toLocaleLowerCase() === target);
      if (!row) return { ok: false, error: "Usuario no encontrado." };
      const assignments = normalizeAssignments(args[2]);
      if (Array.isArray(args[2]) && args[2].length !== assignments.length) return { ok: false, error: "Hay asignaciones incompletas o con un tipo no válido." };
      const role = String(row.ROL || "USUARIO").toUpperCase();
      const permissions = parsePermissions(row.PERMISOS_JSON, role);
      permissions.asignaciones = assignments;
      await requestTable(env, USERS_TABLE, { method: "PUT", updates: [{ row_id: row._id, row: { PERMISOS_JSON: JSON.stringify(permissions) } }] });
      await addAudit(env, { username: admin.username, role: admin.rol, action: "ASIGNAR_ACTIVIDADES", detail: { usuario_objetivo: row.USERNAME, asignaciones: assignments } });
      return { ok: true, username: row.USERNAME, asignaciones };
    }
    case "adminListarHistorial": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const rows = await allRows(env, AUDIT_TABLE);
      const limit = Math.max(20, Math.min(Number(args[1]) || 500, 2000));
      return { ok: true, listado: rows.slice(-limit).reverse().map(toAuditRecord) };
    }
    case "adminObtenerHistorialYEstadisticas": {
      const admin = await requireAdmin(args[0], env);
      if (admin.error) return { ok: false, error: admin.error };
      const users = (await authUsersRows(env)).map(normalizeUser).filter((user) => user.username);
      // Se cargan hasta 10.000 movimientos recientes en una sola consulta de la pestaña; los filtros se aplican en memoria para no generar nuevas lecturas al filtrar.
      const audit = (await allRows(env, AUDIT_TABLE)).slice(-10_000).reverse().map(toAuditRecord);
      const stats = new Map();
      for (const user of users) stats.set(user.username, { username: user.username, nombreCompleto: user.nombreCompleto, rol: user.rol, correo: user.correo, fechaRegistro: user.fechaRegistro, ultimoAcceso: user.ultimoAcceso, totalAcciones: 0, cambioEstado: 0, editarCampo: 0, loginOk: 0, loginFallido: 0, cambioPermisos: 0, registroUsuario: 0, otras: 0, opas: new Set() });
      for (const item of audit) {
        const stat = stats.get(item.username) || { username: item.username, nombreCompleto: "", rol: item.rol || "USUARIO", correo: "", fechaRegistro: "", ultimoAcceso: "", totalAcciones: 0, cambioEstado: 0, editarCampo: 0, loginOk: 0, loginFallido: 0, cambioPermisos: 0, registroUsuario: 0, otras: 0, opas: new Set() };
        stat.totalAcciones++;
        const field = ({ CAMBIO_ESTADO: "cambioEstado", EDITAR_CAMPO: "editarCampo", LOGIN_OK: "loginOk", LOGIN_FALLIDO: "loginFallido", CAMBIO_PERMISOS: "cambioPermisos", REGISTRO_USUARIO: "registroUsuario" })[item.tipoAccion] || "otras";
        stat[field]++;
        if (item.opaAfectada) stat.opas.add(item.opaAfectada);
        stats.set(item.username, stat);
      }
      const resumenUsuarios = [...stats.values()].map(({ opas, ...item }) => ({ ...item, opasUnicasTocadas: opas.size })).sort((a, b) => b.totalAcciones - a.totalAcciones);
      const totalCambiosEstado = resumenUsuarios.reduce((sum, item) => sum + item.cambioEstado, 0);
      const totalEdicionesCampo = resumenUsuarios.reduce((sum, item) => sum + item.editarCampo, 0);
      return { ok: true, resumenUsuarios, listado: audit, totalesGlobales: { totalUsuariosRegistrados: users.length, totalAccionesSistema: audit.length, totalCambiosEstado, totalEdicionesCampo, totalOPAsTocadas: new Set(audit.map((item) => item.opaAfectada).filter(Boolean)).size } };
    }
    default:
      return { ok: false, error: `La función ${functionName} no está disponible en autenticación.` };
  }
}

async function requireAdmin(token, env) {
  const user = await authenticatedUser(token, env);
  return user && (user.rol === "ADMINISTRADOR" || user.permisos.panel_admin) ? user : { error: "Acceso denegado. Solo administrador." };
}

function toAuditRecord(row) {
  return {
    tsISO: String(row.TIMESTAMP_ISO || ""), tsLocal: String(row.FECHA_HORA_LOCAL || ""),
    username: String(row.USERNAME || ""), rol: String(row.ROL || ""), tipoAccion: String(row.TIPO_ACCION || ""),
    detalleJSON: String(row.DETALLE_JSON || ""), opaAfectada: String(row.OPA_AFECTADA || ""),
    hojaAfectada: String(row.HOJA_AFECTADA || ""), filaAfectada: String(row.FILA_AFECTADA || ""),
  };
}

export const AUTH_TABLE_COLUMNS = { users: USER_COLUMNS, audit: AUDIT_COLUMNS };
