/**
 * Helpers logs Docker / texte (demux, ANSI, niveaux)
 */

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

/**
 * Démultiplexe le flux multiplexé Docker (header 8 octets + payload)
 */
function demuxDockerLogs(buffer) {
  const result = [];
  let offset = 0;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      // reste non multiplexé (TTY) — traiter comme texte brut
      result.push(buf.slice(offset).toString('utf8'));
      break;
    }
    const streamType = buf[offset];
    const length = buf.readUInt32BE(offset + 4);
    // Heuristique : si length absurde, traiter le reste en brut
    if (length > 10 * 1024 * 1024 || (streamType > 2 && streamType !== 0)) {
      result.push(buf.slice(offset).toString('utf8'));
      break;
    }
    offset += 8;
    if (offset + length > buf.length) {
      result.push(buf.slice(offset - 8).toString('utf8'));
      break;
    }
    const chunk = buf.slice(offset, offset + length);
    offset += length;
    result.push(chunk.toString('utf8'));
  }
  return stripAnsi(result.join(''));
}

/**
 * Stream demuxer progressif pour follow=true
 */
function createDockerLogDemuxer(onChunk) {
  let pending = Buffer.alloc(0);
  return {
    push(data) {
      pending = Buffer.concat([pending, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      while (pending.length >= 8) {
        const streamType = pending[0];
        const length = pending.readUInt32BE(4);
        if (length > 10 * 1024 * 1024 || (streamType > 2 && streamType !== 0)) {
          // TTY / non multiplexé
          const text = stripAnsi(pending.toString('utf8'));
          pending = Buffer.alloc(0);
          if (text) onChunk(text);
          return;
        }
        if (pending.length < 8 + length) return;
        const payload = pending.slice(8, 8 + length).toString('utf8');
        pending = pending.slice(8 + length);
        const text = stripAnsi(payload);
        if (text) onChunk(text);
      }
    },
    flush() {
      if (pending.length) {
        const text = stripAnsi(pending.toString('utf8'));
        pending = Buffer.alloc(0);
        if (text) onChunk(text);
      }
    },
  };
}

function detectLogLevel(line) {
  const s = String(line || '');
  if (/\b(error|err|fatal|panic|crit|critical|emerg)\b|\b5\d{2}\b/i.test(s)) {
    return 'error';
  }
  if (/\b(warn|warning)\b|\b4\d{2}\b/i.test(s)) {
    return 'warn';
  }
  if (/\b(info|notice|debug)\b/i.test(s)) {
    return 'info';
  }
  return 'default';
}

function splitLines(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
}

function filterLines(text, filter) {
  if (!filter) return text;
  const q = String(filter).toLowerCase();
  return splitLines(text)
    .filter((l) => l.toLowerCase().includes(q))
    .join('\n');
}

function countErrors(text) {
  let errors = 0;
  let warns = 0;
  for (const line of splitLines(text)) {
    if (!line.trim()) continue;
    const lvl = detectLogLevel(line);
    if (lvl === 'error') errors += 1;
    else if (lvl === 'warn') warns += 1;
  }
  return { errors, warns, lines: splitLines(text).filter((l) => l.trim()).length };
}

module.exports = {
  stripAnsi,
  demuxDockerLogs,
  createDockerLogDemuxer,
  detectLogLevel,
  splitLines,
  filterLines,
  countErrors,
};
