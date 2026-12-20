// Only a new one-shot session, addressed by the ID returned by this invocation.
// Never select the newest session, search transcripts for prompts or read a terminal.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';

export function requireData(ok: unknown): asserts ok {
  if (!ok) throw new Error('session_unconfirmed');
}

export function bounded(path: string) {
  requireData(realpathSync(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const a = fstatSync(fd);
    requireData(a.isFile() && a.size > 0 && a.size <= 8 * 1024 * 1024);
    const bytes = Buffer.alloc(a.size);
    requireData(readSync(fd, bytes, 0, a.size, 0) === a.size);
    const b = lstatSync(path);
    requireData(a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs);
    return new TextDecoder('utf8', { fatal: true }).decode(bytes);
  } finally { closeSync(fd); }
}

export function records(raw: string) {
  requireData(raw.endsWith('\n'));
  return raw.slice(0, -1).split('\n').map(line => JSON.parse(line));
}

function text(parts: { type: string; text?: string }[]) {
  requireData(Array.isArray(parts));
  const chunks = parts.filter(p => p.type === 'text' || p.type === 'Text');
  requireData(chunks.every(p => typeof p.text === 'string'));
  const result = chunks.map(p => p.text).join('');
  requireData(result.trim());
  return result;
}

export function claude(raw: string, id: string, task: string) {
  let previous: string | null = null, started = false, answer: string | undefined;
  for (const r of records(raw)) {
    if (!['user', 'assistant', 'attachment', 'progress', 'system'].includes(r.type)) continue;
    if (!r.uuid && r.type !== 'user' && r.type !== 'assistant') continue;
    requireData(r.sessionId === id && r.cwd === process.cwd() && !r.isSidechain && !r.isApiErrorMessage);
    requireData(r.parentUuid === previous && typeof r.uuid === 'string' && r.uuid && r.uuid !== previous);
    previous = r.uuid;
    if (r.type === 'user') {
      const body = r.message.content;
      if (!started) {
        requireData(body === task || (Array.isArray(body) && body.length === 1 && text(body) === task));
        started = true;
      } else requireData(!answer && Array.isArray(body) && body.every(p => p.type === 'tool_result'));
    } else if (r.type === 'assistant') {
      requireData(started && !answer && r.message.role === 'assistant');
      if (r.message.stop_reason === 'end_turn') answer = text(r.message.content);
      else requireData(!r.message.stop_reason || r.message.stop_reason === 'tool_use');
    }
  }
  requireData(answer);
  return answer;
}

export function codex(raw: string, id: string, task: string, model?: string) {
  const [meta, ...rows] = records(raw);
  requireData(meta.type === 'session_meta' && meta.payload.id === id && meta.payload.cwd === process.cwd());
  let turn = '', input = false, context = false, done = false, result = '';
  for (const { type, payload: p } of rows) {
    if (type === 'turn_context') {
      requireData(turn && p.turn_id === turn && p.cwd === process.cwd() && (!model || p.model === model));
      context = true;
    }
    requireData(type !== 'session_meta' && !(done && type === 'response_item'));
    if (type !== 'event_msg') continue;
    requireData(!done && !['error', 'turn_aborted', 'task_aborted'].includes(p.type));
    if (p.type === 'task_started') {
      requireData(!turn && typeof p.turn_id === 'string' && p.turn_id);
      turn = p.turn_id;
    } else if (p.type === 'item_completed') {
      requireData(turn && p.thread_id === id && p.turn_id === turn);
      if (p.item.type === 'UserMessage') {
        requireData(!input && p.item.content.length === 1 && text(p.item.content) === task);
        input = true;
      } else if (p.item.type === 'AgentMessage' && p.item.phase === 'final_answer') {
        requireData(input && !result);
        result = text(p.item.content);
      }
    } else if (p.type === 'task_complete') {
      requireData(result && p.turn_id === turn && p.last_agent_message === result);
      done = true;
    }
  }
  requireData(context && done);
  return result;
}

export function opencode(raw: string, id: string, task: string, model?: string) {
  // OpenCode stores sessions in SQLite. Use its own export rather than depending on the DB schema.
  const { info, messages } = JSON.parse(raw);
  requireData(info.id === id && info.directory === process.cwd() && messages.length >= 2);
  const user = messages[0].info;
  for (const [index, { info: m, parts }] of messages.entries()) {
    requireData(m.sessionID === id && m.id && !m.error &&
      Array.isArray(parts) && parts.every(p => p.sessionID === id && p.messageID === m.id));
    if (!index) {
      requireData(m.role === 'user' && parts.length === 1 && text(parts) === task);
      if (model && m.model) requireData(m.model.providerID + '/' + m.model.modelID === model);
    } else {
      requireData(m.role === 'assistant' && m.parentID === user.id && m.time?.completed &&
        (!model || m.providerID + '/' + m.modelID === model));
      requireData(m.finish === (index === messages.length - 1 ? 'stop' : 'tool-calls'));
    }
  }
  return text(messages.at(-1).parts);
}

export function agy(raw: string, task: string) {
  const steps = records(raw);
  requireData(steps.every((step, i) => Number.isSafeInteger(step.step_index) &&
    (!i || step.step_index >= steps[i - 1].step_index)));
  const inputs = steps.filter(s => s.type === 'USER_INPUT');
  requireData(inputs.length === 1 && inputs[0].status === 'DONE' && inputs[0].content === task);
  const last = steps.at(-1);
  requireData(Number.isSafeInteger(last.step_index) && last.step_index > inputs[0].step_index &&
    last.type === 'PLANNER_RESPONSE' && last.source === 'MODEL' && last.status === 'DONE' &&
    typeof last.content === 'string' && last.content.trim());
  return last.content as string;
}
