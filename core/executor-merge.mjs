import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fail } from "./errors.mjs";

export function randomId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

export function sha256Bytes(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function readBytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function ensureNotSymlink(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) fail("target-symlink", `refusing to write through symlink: ${file}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function writeAtomic(file, data, mode = 0o644) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  ensureNotSymlink(file);
  const tmp = path.join(dir, `.${path.basename(file)}.dshforge-${process.pid}-${crypto.randomBytes(3).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

const BEGIN = (id) => `<!-- dsh-forge:begin ${id} -->`;
const END = (id) => `<!-- dsh-forge:end ${id} -->`;

export function mergeBlock(existing, blockId, content) {
  const begin = BEGIN(blockId);
  const end = END(blockId);
  const start = existing.indexOf(begin);
  const finish = existing.indexOf(end);
  if (start !== -1 || finish !== -1) {
    if (start === -1 || finish === -1 || finish < start) fail("block-malformed", `managed block ${blockId} is malformed`);
    if (existing.indexOf(begin, start + begin.length) !== -1 || existing.indexOf(end, finish + end.length) !== -1) {
      fail("block-duplicate", `managed block ${blockId} appears more than once`);
    }
    return existing.slice(0, start) + begin + "\n" + content.trimEnd() + "\n" + end + existing.slice(finish + end.length);
  }
  const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${prefix}${begin}\n${content.trimEnd()}\n${end}\n`;
}

export function mergeJson(existing, patch) {
  let base = {};
  if (existing.trim()) {
    try {
      base = JSON.parse(existing);
    } catch (error) {
      fail("json-invalid", `existing JSON is invalid: ${error.message}`);
    }
  }
  const merge = (left, right) => {
    if (Array.isArray(right)) return right.slice();
    if (right && typeof right === "object") {
      const out = left && typeof left === "object" && !Array.isArray(left) ? { ...left } : {};
      for (const [key, value] of Object.entries(right)) out[key] = merge(out[key], value);
      return out;
    }
    return right;
  };
  return JSON.stringify(merge(base, patch), null, 2) + "\n";
}

function tomlLiteral(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlLiteral).join(", ")}]`;
  fail("toml-value", `unsupported TOML value for ${JSON.stringify(value)}`);
}

export function mergeToml(existing, patch) {
  const beginMarker = "# dsh-forge:begin config";
  const endMarker = "# dsh-forge:end config";
  const countMarker = (text, marker) => {
    let count = 0;
    let offset = 0;
    while (true) {
      const index = text.indexOf(marker, offset);
      if (index === -1) return count;
      count += 1;
      offset = index + marker.length;
    }
  };
  const beginCount = countMarker(existing, beginMarker);
  const endCount = countMarker(existing, endMarker);
  if (beginCount !== endCount || beginCount > 1) {
    fail("toml-block-malformed", "dsh-forge TOML block must have exactly one begin/end pair");
  }
  if (beginCount === 1) {
    const beginIndex = existing.indexOf(beginMarker);
    const endIndex = existing.indexOf(endMarker);
    if (endIndex < beginIndex) fail("toml-block-malformed", "dsh-forge TOML block markers are out of order");
  }
  const tableMatch = /^[ \t]*\[[^\r\n]+\][ \t]*(?:#.*)?$/m.exec(existing);
  let head = tableMatch ? existing.slice(0, tableMatch.index) : existing;
  const tail = tableMatch ? existing.slice(tableMatch.index) : "";
  const inserted = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) fail("toml-key", `unsupported TOML bare key ${JSON.stringify(key)}`);
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`^([ \\t]*)${escaped}[ \\t]*=.*$`, "m");
    const line = `${key} = ${tomlLiteral(value)}`;
    if (pattern.test(head)) head = head.replace(pattern, `$1${line}`);
    else inserted.push(line);
  }
  if (inserted.length) {
    const beginIdx = head.indexOf(beginMarker);
    const endIdx = head.indexOf(endMarker);
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      const prefix = head.slice(0, endIdx).endsWith("\n") ? "" : "\n";
      head = `${head.slice(0, endIdx)}${prefix}${inserted.join("\n")}\n${head.slice(endIdx)}`;
    } else if (beginIdx !== -1 || endIdx !== -1) {
      fail("toml-block-malformed", "dsh-forge TOML block must be entirely before the first table");
    } else {
      const trimmed = head.trimEnd();
      const block = `${beginMarker}\n${inserted.join("\n")}\n${endMarker}\n`;
      head = trimmed.length === 0 ? block : `${trimmed}\n\n${block}`;
    }
  }
  const combined = tail
    ? `${head.trimEnd()}${head.trimEnd().length ? "\n\n" : ""}${tail}`
    : head;
  return combined.endsWith("\n") ? combined : `${combined}\n`;
}

const YAML_KEY = /^[A-Za-z0-9_.-]+$/;

function yamlScalar(value, indent = 0) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value);
  if (typeof value === "string") {
    if (value.includes("\n")) {
      const pad = " ".repeat(indent + 2);
      const body = value.replace(/\r\n/g, "\n").split("\n").map((line) => (line ? `${pad}${line}` : "")).join("\n");
      return `|-\n${body}`;
    }
    return JSON.stringify(value);
  }
  fail("yaml-value", `unsupported YAML scalar ${JSON.stringify(value)}`);
}

function renderYamlEntries(obj, indent = 0) {
  const pad = " ".repeat(indent);
  const lines = [];
  for (const [key, value] of Object.entries(obj)) {
    if (!YAML_KEY.test(key)) fail("yaml-key", `unsupported YAML key ${JSON.stringify(key)}`);
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${key}: []`);
        continue;
      }
      lines.push(`${pad}${key}:`);
      for (const item of value) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const nested = renderYamlEntries(item, indent + 4);
          if (nested.length === 0) lines.push(`${pad}  - {}`);
          else {
            lines.push(`${pad}  - ${nested[0].trimStart()}`);
            lines.push(...nested.slice(1));
          }
        } else {
          lines.push(`${pad}  - ${yamlScalar(item, indent + 2)}`);
        }
      }
    } else if (value && typeof value === "object") {
      const keys = Object.keys(value);
      if (keys.length === 0) lines.push(`${pad}${key}: {}`);
      else {
        lines.push(`${pad}${key}:`);
        lines.push(...renderYamlEntries(value, indent + 2));
      }
    } else {
      lines.push(`${pad}${key}: ${yamlScalar(value, indent)}`);
    }
  }
  return lines;
}

function findTopLevelYamlSection(lines, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^${escaped}:(?:\\s*(?:\\{\\}|#.*))?$`);
  const start = lines.findIndex((line) => headerRe.test(line));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() === "" || /^[ \t]/.test(line) || /^\s*#/.test(line)) end += 1;
    else break;
  }
  return { start, end };
}

export function mergeYaml(existing, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    fail("yaml-patch", "YAML patch must be a plain object");
  }
  const beginMarker = "# dsh-forge:begin config";
  const endMarker = "# dsh-forge:end config";
  const source = String(existing ?? "").replace(/\r\n/g, "\n");
  const countMarker = (text, marker) => {
    let count = 0;
    let offset = 0;
    while (true) {
      const index = text.indexOf(marker, offset);
      if (index === -1) return count;
      count += 1;
      offset = index + marker.length;
    }
  };
  const beginCount = countMarker(source, beginMarker);
  const endCount = countMarker(source, endMarker);
  if (beginCount !== endCount || beginCount > 1) {
    fail("yaml-block-malformed", "dsh-forge YAML block must have exactly one begin/end pair");
  }
  let baseText = source;
  if (beginCount === 1) {
    const blockRe = /^[ \t]*# dsh-forge:begin config[\s\S]*?^[ \t]*# dsh-forge:end config\n?/m;
    const match = blockRe.exec(source);
    if (!match) fail("yaml-block-malformed", "dsh-forge YAML block markers are out of order");
    baseText = `${source.slice(0, match.index)}${source.slice(match.index + match[0].length)}`.replace(/\n{3,}/g, "\n\n").trimEnd();
    if (baseText) baseText += "\n";
  }

  let baseLines = baseText ? baseText.split("\n") : [];
  if (baseLines.length && baseLines[baseLines.length - 1] === "") baseLines.pop();

  const blockEntries = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!YAML_KEY.test(key)) fail("yaml-key", `unsupported YAML key ${JSON.stringify(key)}`);
    const section = findTopLevelYamlSection(baseLines, key);
    if (section && value && typeof value === "object" && !Array.isArray(value) && Object.keys(patch).length === 1) {
      // Single top-level mapping already exists outside the managed block: strip colliding child keys
      // inside that section and splice an indented managed block at the end of that mapping.
      const before = baseLines.slice(0, section.start + 1);
      if (new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*\\{\\}`).test(before[before.length - 1])) {
        before[before.length - 1] = `${key}:`;
      }
      const children = baseLines.slice(section.start + 1, section.end);
      const after = baseLines.slice(section.end);
      const childIndentMatch = children.map((line) => /^([ \t]+)(?!#)[A-Za-z0-9_.-]+:/.exec(line)).find(Boolean);
      const childIndent = childIndentMatch ? childIndentMatch[1] : "  ";
      const childIndentLen = childIndent.length;
      const patchChildKeys = new Set(Object.keys(value));
      const keptChildren = [];
      let skipping = false;
      for (const line of children) {
        const escapedIndent = childIndent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = new RegExp(`^${escapedIndent}([A-Za-z0-9_.-]+):`).exec(line);
        if (m) {
          skipping = patchChildKeys.has(m[1]);
          if (!skipping) keptChildren.push(line);
        } else if (!skipping) {
          keptChildren.push(line);
        }
      }
      const renderedChildren = renderYamlEntries(value, childIndentLen);
      const indentedBlock = [
        `${childIndent}${beginMarker}`,
        ...renderedChildren,
        `${childIndent}${endMarker}`,
      ];
      const nextLines = [...before, ...keptChildren, ...indentedBlock, ...after];
      return `${nextLines.join("\n").trimEnd()}\n`;
    }
    if (section) {
      baseLines.splice(section.start, section.end - section.start);
    }
    blockEntries[key] = value;
  }

  const blockBody = renderYamlEntries(blockEntries, 0);
  const head = baseLines.join("\n").trimEnd();
  const block = `${beginMarker}\n${blockBody.join("\n")}\n${endMarker}\n`;
  return head.length === 0 ? block : `${head}\n\n${block}`;
}

export function mergeFile(existing, action) {
  if (action.op === "write-file" || action.op === "write-shim") return action.content;
  if (action.op === "merge-block") return mergeBlock(existing, action.blockId, action.content);
  if (action.op === "merge-json") return mergeJson(existing, action.value);
  if (action.op === "merge-toml") return mergeToml(existing, action.value);
  if (action.op === "merge-yaml") return mergeYaml(existing, action.value);
  fail("action-op", `unsupported file action ${action.op}`);
}
