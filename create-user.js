// Add a Studio account from the command line (e.g. to recover access).
//   npm run create-user -- someone@example.com 'a-long-password' "Their Name" --admin
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createUser } from './auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const args = process.argv.slice(2).filter((a) => a !== '--admin');
const [email, password, name = ''] = args;
if (!email || !password) {
  console.log('Usage: npm run create-user -- <email> <password> [name] [--admin]');
  process.exit(1);
}
const db = openDb(path.join(DATA, 'fixframe.db'));
try {
  const u = createUser(db, { email, password, name, role: process.argv.includes('--admin') ? 'admin' : 'editor' });
  console.log(`Created ${u.role} ${u.email}`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
