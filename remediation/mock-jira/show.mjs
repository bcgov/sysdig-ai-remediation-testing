#!/usr/bin/env node
// Terminal view: node show.mjs (table) | node show.mjs TFRS-1 (full ticket) | node show.mjs TFRS-1 --json
import { load } from './store.mjs';

const db = load();
const [key, flag] = process.argv.slice(2);

if (key) {
  const i = db.issues.find((x) => x.key === key);
  if (!i) { console.error(`${key} not found`); process.exit(1); }
  if (flag === '--json') { console.log(JSON.stringify(i, null, 2)); process.exit(0); }
  const f = i.fields;
  console.log(`${i.key} [${f.status.name}] ${f.priority.name} ${f.issuetype.name}\n${f.summary}\nAssignee: ${f.assignee?.displayName ?? 'Unassigned'}  Reporter: ${f.reporter.displayName}\nLabels: ${f.labels.join(', ')}\n\n${f.description}`);
  f.comment.comments.forEach((c) => console.log(`\n--- comment ${c.id} by ${c.author.displayName} (${c.created})\n${c.body}`));
  i.changelog.histories.forEach((h) => h.items.forEach((x) => console.log(`\n[history ${h.created}] ${x.field}: ${x.fromString ?? 'None'} -> ${x.toString ?? 'None'}`)));
} else if (!db.issues.length) {
  console.log('No mock tickets yet.');
} else {
  console.log('| Key | Status | Priority | Assignee | Summary |\n|---|---|---|---|---|');
  db.issues.forEach((i) => console.log(`| ${i.key} | ${i.fields.status.name} | ${i.fields.priority.name} | ${i.fields.assignee?.displayName ?? '-'} | ${i.fields.summary} |`));
}
