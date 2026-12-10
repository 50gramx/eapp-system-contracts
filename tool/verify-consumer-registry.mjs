// Every capability code in the consumer registry manifest must be in the dart consumer's
// generated registry, or the chain fails here (11 Dec 2026). Before this, a consumer that
// lagged the contracts passed every run: the Dart consumer step pushed nothing and nobody
// read the result, so eapp-live built against a registry without the newest doors.
//
// usage: node tool/verify-consumer-registry.mjs <consumer-registry-manifest.json> <mesh_registry.g.dart>
import fs from 'node:fs';

const [manifestFile, registryFile] = process.argv.slice(2);
if (!manifestFile || !registryFile) {
  console.error('usage: node tool/verify-consumer-registry.mjs <manifest.json> <mesh_registry.g.dart>');
  process.exit(2);
}

const codes = new Set();
(function walk(value) {
  if (Array.isArray(value)) return value.forEach(walk);
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'capabilityCode' && typeof child === 'string') codes.add(child);
      else walk(child);
    }
  }
})(JSON.parse(fs.readFileSync(manifestFile, 'utf8')));

if (codes.size === 0) {
  console.log(`::error::${manifestFile} names no capability codes: the manifest is empty`);
  process.exit(1);
}

const registry = fs.readFileSync(registryFile, 'utf8');
const missing = [...codes].filter((code) => !registry.includes(`'${code}'`)).sort();
for (const code of missing) {
  console.log(`::error::${code} is in the contracts but not in the dart consumer's generated registry`);
}
if (missing.length) {
  console.log(`${missing.length} of ${codes.size} door(s) missing: the dart consumer is behind the contracts`);
  process.exit(1);
}
console.log(`all ${codes.size} doors are in the dart consumer registry`);
