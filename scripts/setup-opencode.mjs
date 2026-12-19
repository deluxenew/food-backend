/* global process, console */
// scripts/setup-opencode.mjs — Node >= 20, без зависимостей.
// Использование: node scripts/setup-opencode.mjs [--force]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(root, 'docs/agent-prompts.md');
const force = process.argv.includes('--force');
if (!existsSync(src)) {
  console.error('Нет docs/agent-prompts.md — вставьте корпус промтов (заголовки "## Промт R…").');
  process.exit(1);
}

const SEQ = [
  'R0.1', 'R0.2', 'R0.3', 'R0.4', 'R0.5',
  'R1.1a', 'R1.1b', 'R1.2a', 'R1.2b', 'R1.2c', 'R1.3a', 'R1.3b',
  'R1.4a', 'R1.4b', 'R1.4c', 'R1.5a', 'R1.5b', 'R1.1c', 'R1.1d',
  'R2.1a', 'R2.1b', 'R2.1c', 'R2.2a', 'R2.2b', 'R2.3a', 'R2.3b', 'R2.4a', 'R2.4b', 'R2.5a', 'R2.5b',
  'R3.1a', 'R3.1b', 'R3.1c', 'R3.2a', 'R3.2b', 'R3.3a', 'R3.3b', 'R3.4', 'R3.5a', 'R3.5b', 'R3.6a', 'R3.6b', 'R3.6c',
];

const lines = readFileSync(src, 'utf8').split(/\r?\n/);
const tasks = [];
let cur = null;
let inFence = false;
let buf = [];
for (const line of lines) {
  const h = line.match(/^#{2,4}\s+Промт\s+(R\d+\.\d+[a-z]?)\s*[—–-]\s*(.+?)\s*$/);
  if (h && !inFence) {
    cur = { id: h[1], title: h[2], body: null };
    tasks.push(cur);
    continue;
  }
  if (cur && cur.body === null) {
    if (!inFence && /^```text\s*$/.test(line)) {
      inFence = true;
      buf = [];
      continue;
    }
    if (inFence) {
      if (/^```\s*$/.test(line)) {
        inFence = false;
        cur.body = buf.join('\n');
        continue;
      }
      buf.push(line);
    }
  }
}

const tasksDir = resolve(root, 'docs/tasks');
const cmdDir = resolve(root, '.opencode/command');
mkdirSync(tasksDir, { recursive: true });
mkdirSync(cmdDir, { recursive: true });

const slug = (id) => id.toLowerCase().replace('.', '-');
let written = 0;
for (const t of tasks) {
  if (!t.body) {
    console.warn(`Пропуск ${t.id}: не найден fenced-блок тела`);
    continue;
  }
  const taskFile = resolve(tasksDir, `${t.id}.md`);
  const cmdFile = resolve(cmdDir, `${slug(t.id)}.md`);
  if (!force && (existsSync(taskFile) || existsSync(cmdFile))) {
    console.warn(`Пропуск ${t.id}: уже существует (--force для перезаписи)`);
    continue;
  }
  writeFileSync(taskFile, `# ${t.id} — ${t.title}\n\n${t.body}\n`, 'utf8');
  const desc = `${t.id} — ${t.title}`.replace(/"/g, "'");
  const cmd = `---\ndescription: "${desc}"\nagent: build\n---\n` +
    `Выполни задачу строго по спецификации: @docs/tasks/${t.id}.md\n` +
    `Правила репозитория загружены из AGENTS.md.\n` +
    `По завершении: гейты → коммит → push → дождись зелёного CI → отчёт по шаблону.\n` +
    `Дополнительные указания: $ARGUMENTS\n`;
  writeFileSync(cmdFile, cmd, 'utf8');
  written++;
}

const byId = new Map(tasks.map((t) => [t.id, t]));
const index = ['# Индекс задач (порядок исполнения)', ''];
for (const id of SEQ) {
  const t = byId.get(id);
  index.push(t ? `- [ ] ${id} — ${t.title} → \`/${slug(id)}\`` : `- [ ] ${id} — (нет в корпусе)`);
}
writeFileSync(resolve(tasksDir, 'INDEX.md'), index.join('\n') + '\n', 'utf8');
console.log(`Готово: ${written} задач → docs/tasks/ + .opencode/command/. Индекс: docs/tasks/INDEX.md`);
