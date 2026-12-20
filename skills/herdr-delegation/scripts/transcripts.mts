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
  let previous: string | null = null, started = false;
  let finalId: string | undefined;
  const parts: { type: string; text: string }[] = [];
  for (const r of records(raw)) {
    if (!['user', 'assistant', 'attachment', 'progress', 'system'].includes(r.type)) continue;
    if (!r.uuid && r.type !== 'user' && r.type !== 'assistant') continue;
    requireData(r.sessionId === id && r.cwd === process.cwd() && !r.isSidechain);
    requireData(r.parentUuid === previous && typeof r.uuid === 'string' && r.uuid && r.uuid !== previous);
    previous = r.uuid;
    if (r.isApiErrorMessage) {
      requireData(started && r.type === 'assistant');
      if (r.apiErrorStatus === 401) throw new Error('claude_auth_failed');
      if (r.apiErrorStatus === 429) throw new Error('claude_rate_limited');
      throw new Error('session_unconfirmed');
    }
    if (r.type === 'user') {
      const body = r.message.content;
      if (!started) {
        requireData(body === task || (Array.isArray(body) && body.length === 1 && text(body) === task));
        started = true;
      } else requireData(!parts.length && Array.isArray(body) && body.every(p => p.type === 'tool_result'));
    } else if (r.type === 'assistant') {
      const { role, id: messageId, content, stop_reason } = r.message;
      requireData(started && role === 'assistant');
      if (stop_reason !== 'end_turn') {
        requireData(!parts.length && (!stop_reason || stop_reason === 'tool_use'));
        continue;
      }
      // Claude may persist thinking and text as distinct rows of one final message.
      if (parts.length) requireData(typeof finalId === 'string' && finalId && messageId === finalId);
      requireData(Array.isArray(content) && content.length &&
        content.every(p => ['thinking', 'redacted_thinking', 'text'].includes(p.type)));
      finalId = messageId;
      parts.push(...content);
    }
  }
  return text(parts);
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

export function agy(raw: string, task: string, model?: string) {
  const steps = records(raw);
  requireData(steps.every((step, i) => Number.isSafeInteger(step.step_index) &&
    (!i || step.step_index >= steps[i - 1].step_index)));
  const inputs = steps.filter(s => s.type === 'USER_INPUT');
  const input = inputs[0];
  requireData(inputs.length === 1 && input.status === 'DONE' && input.source === 'USER_EXPLICIT');
  // agy 1.6 wraps the literal request before adding clock and model metadata.
  const request = '<USER_REQUEST>\n' + task + '\n</USER_REQUEST>';
  requireData(typeof input.content === 'string' && input.content.startsWith(request));
  const suffix = input.content.slice(request.length);
  requireData((!suffix || suffix.startsWith('\n<ADDITIONAL_METADATA>\n')) && !/<\/?USER_REQUEST>/.test(suffix));
  const last = steps.at(-1);
  requireData(last.step_index > input.step_index && (!model || last.model === model) &&
    last.type === 'PLANNER_RESPONSE' && last.source === 'MODEL' && last.status === 'DONE' &&
    typeof last.content === 'string' && last.content.trim());
  return last.content as string;
}
