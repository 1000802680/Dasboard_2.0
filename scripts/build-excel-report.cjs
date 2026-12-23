// Uso: node scripts/build-excel-report.cjs ruta/al/archivo.xlsx
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = path.resolve(__dirname, "..");
const input = process.argv[2];
if (!input) throw new Error("Indica la ruta del archivo Excel.");
const lib = fs.readFileSync(path.join(root, "public/xlsx.full.min.js"), "utf8");
const moduleShim = { exports: {} };
new Function("module", "exports", "require", lib)(moduleShim, moduleShim.exports, require);
const source = fs.readFileSync(path.join(root, "public/excel-analisis.js"), "utf8");
const end = source.indexOf("  function fillSelect");
if (end < 0) throw new Error("No se encontró el lector de Excel.");
const context = { TextDecoder, window: {} };
vm.runInNewContext(source.slice(0, end) + "globalThis.parseWorkbook = parseWorkbook;\n})();", context);
const parsed = context.parseWorkbook(moduleShim.exports, fs.readFileSync(input));
if (!parsed.rows.length) throw new Error("El archivo no contiene OPAs.");
const report = {
  name: path.basename(input),
  uploadedAt: new Date().toISOString(),
  sheets: parsed.sheets,
  rows: parsed.rows.map(({ opa, sheet, brand, project, type, product, status, rank, modified, createdDate, stageDate }) =>
    ({ opa, sheet, brand, project, type, product, status, rank, modified, createdDate, stageDate }))
};
fs.writeFileSync(path.join(root, "public/excel-publicado.json"), JSON.stringify(report));
console.log("Informe preparado: " + report.rows.length + " OPAs en " + report.sheets.length + " hojas.");
