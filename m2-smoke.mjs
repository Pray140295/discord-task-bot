// Phase 1/2 smoke probes: sandbox (extension live) vs production (extension not yet deployed).
// Fake token everywhere => UNAUTHORIZED path => zero mutation. GET probes are read-only.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const axios = require('axios');

const SBX = 'https://script.google.com/macros/s/AKfycbzKDwLTmQetAJaTMF5flCIddEMb_zRHnvJxr5vG54kj/exec';
const PROD = 'https://script.google.com/macros/s/AKfycbxl0h7Ohq3Ml7PUZnJSW3X-DaLgI1RYZIEEftCJTqfBel9ykQ8v1I04ZbZ_BNhOohN-7Q/exec';
const FAKE = 'INVALID_M2_PROBE_TOKEN_20261205';

const post = (url, body) => axios.post(url, { apiToken: FAKE, ...body }, { timeout: 30000, maxRedirects: 5, headers: { 'Content-Type': 'application/json' } }).then(r => ({ status: r.status, data: r.data })).catch(e => ({ error: e.message }));
const get = url => axios.get(url, { timeout: 30000, maxRedirects: 5 }).then(r => ({ status: r.status, data: r.data })).catch(e => ({ error: e.message }));

const out = {};
out.sandbox_get = await get(SBX);
out.sandbox_newTasks_fakeToken = await post(SBX, { action: 'newTasks', since: 0, limit: 5 });
out.prod_newTasks_fakeToken = await post(PROD, { action: 'newTasks', since: 0, limit: 5 }); // expect INVALID_ACTION (pre-deployment baseline)
out.prod_get = await get(PROD);
console.log(JSON.stringify(out, null, 2));
fs.writeFileSync('DISCORD-V2/G1-CANARY/phase1-smoke.json', JSON.stringify(out, null, 2));
import fs from 'node:fs';
