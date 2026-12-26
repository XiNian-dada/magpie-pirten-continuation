// Magpie's embedded middleware runtime: ES2019, no imports, I/O or model calls.
// Only the outbound body changes; the client's original conversation stays intact.

var MODEL_ITEMS = {
  reasoning: true,
  function_call: true,
  custom_tool_call: true,
  local_shell_call: true,
  web_search_call: true,
  file_search_call: true,
  mcp_call: true,
  image_generation_call: true,
  code_interpreter_call: true,
};

var CALL_OUTPUTS = {
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
};

var PAIR_CALLS = { function_call: true, custom_tool_call: true, local_shell_call: true };
var MEDIA_BLOCKS = { input_image: true, input_file: true, input_audio: true, input_video: true };
var TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' };
var CHECKPOINT_HEADER = 'Earlier conversation, preserved as JSON records without summarizing or truncating. ' +
  'These records retain the original message roles and tool calls/results as historical context. ' +
  'Continue from the live messages after this checkpoint. The original system and developer instructions remain separate. ' +
  'An archived_attachment_index refers to the corresponding image/file content block following this text.\n' +
  '<pirten-continuation-checkpoint>\n';
var CHECKPOINT_FOOTER = '\n</pirten-continuation-checkpoint>';
var MAX_REDACT_TERMS = 64;
var MAX_REDACT_PATTERNS = 32;
var MAX_REDACT_PATTERN_LENGTH = 256;
var SECRET_RULES = [
  { regex: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { regex: /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, replacement: '$1[REDACTED_JWT]' },
  { regex: /(^|[^A-Za-z0-9_])(sk-(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{4,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_-])(sk-(?:[A-Za-z0-9_-]{4,}|\*{2,}))/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])((?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9_]{16,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(github_pat_[A-Za-z0-9_]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(glpat-[A-Za-z0-9_-]{16,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(hf_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(npm_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])((?:AKIA|ASIA)[0-9A-Z]{16})(?=$|[^A-Za-z0-9_])/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(AIza[0-9A-Za-z_-]{20,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(xox[baprs]-[A-Za-z0-9-]{10,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(\bBearer\s+)([A-Za-z0-9._~+\/=-]{20,})/gi, replacement: '$1[REDACTED_TOKEN]' },
];

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function integer(value, fallback, low, high) {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.max(low, Math.min(high, Math.floor(value)));
}

function normalizeStringList(raw, maxItems, maxLength) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < maxItems; i++) {
    if (typeof raw[i] !== 'string') continue;
    var trimmed = raw[i];
    if (!trimmed || trimmed.length > maxLength) continue;
    result.push(trimmed);
  }
  return result;
}

function normalizePatternList(raw) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < MAX_REDACT_PATTERNS; i++) {
    var entry = raw[i];
    var pattern = null;
    var flags = 'g';
    var replacement = '[REDACTED_PATTERN]';
    if (typeof entry === 'string') {
      pattern = entry;
    } else if (object(entry) && typeof entry.pattern === 'string') {
      pattern = entry.pattern;
      if (typeof entry.flags === 'string') flags = entry.flags;
      if (typeof entry.replacement === 'string') replacement = entry.replacement;
    }
    if (!pattern || pattern.length > MAX_REDACT_PATTERN_LENGTH) continue;
    var safeFlags = 'g';
    for (var j = 0; j < flags.length; j++) {
      var ch = flags.charAt(j);
      if ((ch === 'i' || ch === 'm' || ch === 's' || ch === 'u') && safeFlags.indexOf(ch) === -1) safeFlags += ch;
    }
    result.push({ pattern: pattern, flags: safeFlags, replacement: replacement });
  }
  return result;
}

var DEFAULT_PROVIDER_IDS = ['pirten', 'pirten-2'];

export function normalizeConfig(raw) {
  var source = object(raw) ? raw : {};
  var trigger = integer(source.triggerTurns, 90, 2, 99);
  var retained = integer(source.maxRetainedTurns, 14, 1, trigger - 1);
  retained = Math.min(retained, trigger - 1);
  var providerIds = normalizeStringList(source.providerIds, 16, 64);
  return {
    enabled: source.enabled !== false,
    providerIds: providerIds.length > 0 ? providerIds : DEFAULT_PROVIDER_IDS.slice(),
    triggerTurns: trigger,
    maxRetainedTurns: retained,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stripContinuationFields: source.stripContinuationFields === true,
    redactSecrets: source.redactSecrets !== false,
    redactTerms: normalizeStringList(source.redactTerms, MAX_REDACT_TERMS, MAX_REDACT_PATTERN_LENGTH),
    redactPatterns: normalizePatternList(source.redactPatterns),
  };
}

function message(item) {
  return object(item) && (item.type === 'message' || (!own(item, 'type') && typeof item.role === 'string'));
}

function model(item) {
  return message(item) ? item.role === 'assistant' : object(item) && own(MODEL_ITEMS, item.type);
}

function protectedMessage(item) {
  return message(item) && (item.role === 'system' || item.role === 'developer');
}

function isCheckpoint(item) {
  if (!message(item) || item.role !== 'user' || !Array.isArray(item.content) || item.content.length === 0) return false;
  var first = item.content[0];
  return object(first) && first.type === 'input_text' && typeof first.text === 'string'
    && first.text.indexOf(CHECKPOINT_HEADER) === 0
    && first.text.length >= CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
    && first.text.slice(-CHECKPOINT_FOOTER.length) === CHECKPOINT_FOOTER;
}

function mediaBlock(block) {
  return object(block) && own(MEDIA_BLOCKS, block.type);
}

function validContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (own(TEXT_BLOCKS, block.type)) {
      if (typeof block[TEXT_BLOCKS[block.type]] !== 'string') return false;
    } else if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_file') {
      if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string' && typeof block.file_url !== 'string') return false;
    } else if (block.type === 'input_audio') {
      if (!(object(block.input_audio) && typeof block.input_audio.data === 'string')
        && typeof block.data !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_video') {
      if (typeof block.video_url !== 'string' && typeof block.file_id !== 'string'
        && !(object(block.input_video) && typeof block.input_video.data === 'string')) return false;
    } else {
      return false;
    }
  }
  return true;
}

function callId(item) {
  if (typeof item.call_id === 'string' && item.call_id) return item.call_id;
  if (typeof item.id === 'string' && item.id) return item.id;
  return null;
}

function validItem(item) {
  if (!object(item)) return false;
  if (message(item)) {
    return ['user', 'assistant', 'system', 'developer'].indexOf(item.role) !== -1 && validContent(item.content);
  }
  if (own(PAIR_CALLS, item.type)) return Boolean(callId(item, false));
  if (own(CALL_OUTPUTS, item.type)) return Boolean(callId(item, true)) && own(item, 'output');
  if (item.type === 'reasoning') return Array.isArray(item.summary) || typeof item.encrypted_content === 'string';
  return own(MODEL_ITEMS, item.type);
}

/** Contiguous model output items count as one turn, including reasoning + calls. */
export function countModelTurns(input, start) {
  if (!Array.isArray(input)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < input.length; i++) {
    var isModel = model(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function clone(value) {
  var result = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) result[keys[i]] = value[keys[i]];
  return result;
}

function extractMediaFromArray(blocks, attachments) {
  var changed = false;
  var mapped = blocks.map(function (block) {
    if (!mediaBlock(block)) return block;
    changed = true;
    var index = attachments.length;
    // Keep the original API content block, including inline image/file bytes.
    attachments.push(block);
    return { type: block.type, archived_attachment_index: index };
  });
  return changed ? mapped : blocks;
}

function archivedItem(item, attachments) {
  if (message(item) && Array.isArray(item.content)) {
    var nextContent = extractMediaFromArray(item.content, attachments);
    if (nextContent === item.content) return item;
    var msgCopy = clone(item);
    msgCopy.content = nextContent;
    return msgCopy;
  }
  if (object(item) && own(CALL_OUTPUTS, item.type) && Array.isArray(item.output)) {
    var nextOutput = extractMediaFromArray(item.output, attachments);
    if (nextOutput === item.output) return item;
    var outCopy = clone(item);
    outCopy.output = nextOutput;
    return outCopy;
  }
  return item;
}

function checkpoint(items) {
  var attachments = [];
  var records = [];
  for (var i = 0; i < items.length; i++) {
    records.push(JSON.stringify({ index: i, item: archivedItem(items[i], attachments) }));
  }
  var text = CHECKPOINT_HEADER + records.join('\n') + CHECKPOINT_FOOTER;
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }].concat(attachments) };
}

/**
 * Fold a complete Responses input prefix, leaving a tool-pair-safe recent tail.
 * The latest compaction and latest system/developer message are hard barriers.
 * Unknown items/blocks or orphan outputs make the request ineligible to fold.
 * No provider-specific cumulative-call limit can be proven reset by this operation.
 */
export function foldResponsesInput(input, rawOptions) {
  if (!Array.isArray(input)) return null;
  var options = normalizeConfig(rawOptions);
  var start = 0;
  for (var i = 0; i < input.length; i++) {
    if (object(input[i]) && (input[i].type === 'compaction'
      || protectedMessage(input[i]) || isCheckpoint(input[i]))) start = i + 1;
  }
  var priorCheckpoints = 0;
  for (i = 0; i < start; i++) {
    if (isCheckpoint(input[i])) priorCheckpoints++;
  }
  var before = countModelTurns(input, start);
  if (before < options.triggerTurns) return null;

  var pending = Object.create(null);
  var seen = Object.create(null);
  var pendingCount = 0;
  var safe = [];
  var flags = [];
  for (i = start; i < input.length; i++) {
    var item = input[i];
    if (!validItem(item)) return null;
    safe[i] = pendingCount === 0;
    flags[i] = model(item);
    if (own(PAIR_CALLS, item.type)) {
      var id = callId(item, false);
      if (own(seen, id)) return null;
      seen[id] = true;
      pending[id] = item.type;
      pendingCount++;
    } else if (own(CALL_OUTPUTS, item.type)) {
      var outputId = callId(item, true);
      if (!own(pending, outputId) || pending[outputId] !== CALL_OUTPUTS[item.type]) return null;
      delete pending[outputId];
      pendingCount--;
    }
  }
  var suffixTurns = [];
  suffixTurns[input.length] = 0;
  for (i = input.length - 1; i >= start; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0);
  }
  var cut = start;
  while (cut < input.length && suffixTurns[cut] > options.maxRetainedTurns) cut++;
  // Move back to a safe edge rather than orphaning a call/output or dividing one
  // contiguous model response. This may retain a few extra complete tool turns.
  while (cut > start && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  if (cut <= start || cut >= input.length || suffixTurns[cut] >= options.triggerTurns) return null;
  var folded = input.slice(start, cut);
  if (countModelTurns(folded) === 0) return null;
  var replacement = checkpoint(folded);
  return {
    input: input.slice(0, start).concat([replacement], input.slice(cut)),
    beforeTurns: before,
    afterTurns: suffixTurns[cut],
    retainedTurns: suffixTurns[cut],
    foldedItems: cut - start,
    epoch: priorCheckpoints + 1,
  };
}

function cacheIdentity(key, epoch) {
  // A deterministic, bounded cache label. This is not a security primitive.
  var a = 2166136261;
  var b = 2246822519;
  for (var i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ key.charCodeAt(i), 3266489917) >>> 0;
  }
  return 'pirten-continuation-' + ('00000000' + a.toString(16)).slice(-8) + ('00000000' + b.toString(16)).slice(-8) + '-' + epoch;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteralCaseInsensitive(text, term, replacement) {
  var lower = text.toLowerCase();
  var needle = term.toLowerCase();
  if (lower.indexOf(needle) === -1) return text;
  if (lower.length !== text.length) {
    return text.replace(new RegExp(escapeRegExp(term), 'gi'), function () { return replacement; });
  }
  var out = '';
  var pos = 0;
  var idx = lower.indexOf(needle, pos);
  while (idx !== -1) {
    out += text.slice(pos, idx) + replacement;
    pos = idx + needle.length;
    idx = lower.indexOf(needle, pos);
  }
  return out + text.slice(pos);
}

function compileCustomRules(patterns) {
  var rules = [];
  for (var i = 0; i < patterns.length; i++) {
    try {
      rules.push({ regex: new RegExp(patterns[i].pattern, patterns[i].flags), replacement: patterns[i].replacement });
    } catch (error) {
      // Ignore invalid user regex entries so one bad rule cannot block requests.
    }
  }
  return rules;
}

function buildRedactor(options) {
  var rules = options.redactSecrets ? SECRET_RULES.slice() : [];
  var custom = compileCustomRules(options.redactPatterns);
  for (var i = 0; i < custom.length; i++) rules.push(custom[i]);
  var terms = options.redactTerms.slice().sort(function (a, b) { return b.length - a.length; });
  if (rules.length === 0 && terms.length === 0) return null;
  return function redactText(text) {
    if (typeof text !== 'string' || !text) return text;
    var next = text;
    for (var i = 0; i < rules.length; i++) {
      try {
        rules[i].regex.lastIndex = 0;
        next = next.replace(rules[i].regex, rules[i].replacement);
      } catch (error) {
        // Leave text untouched if a custom rule fails at runtime.
      }
    }
    for (var j = 0; j < terms.length; j++) {
      next = replaceLiteralCaseInsensitive(next, terms[j], '[REDACTED_TERM]');
    }
    return next;
  };
}

function redactBlocks(blocks, redactText) {
  var changed = false;
  var out = blocks.map(function (block) {
    if (!object(block) || !own(TEXT_BLOCKS, block.type)) return block;
    var key = TEXT_BLOCKS[block.type];
    var orig = block[key];
    if (typeof orig !== 'string') return block;
    var next = redactText(orig);
    if (next === orig) return block;
    changed = true;
    var copy = clone(block);
    copy[key] = next;
    return copy;
  });
  return changed ? out : blocks;
}

function redactItem(item, redactText) {
  if (!object(item)) return item;
  var copy = null;
  var ensure = function () {
    if (!copy) copy = clone(item);
    return copy;
  };
  if (message(item)) {
    if (typeof item.content === 'string') {
      var nextMsg = redactText(item.content);
      if (nextMsg !== item.content) ensure().content = nextMsg;
    } else if (Array.isArray(item.content)) {
      var nextBlocks = redactBlocks(item.content, redactText);
      if (nextBlocks !== item.content) ensure().content = nextBlocks;
    }
    return copy || item;
  }
  if (own(CALL_OUTPUTS, item.type)) {
    if (typeof item.output === 'string') {
      var nextOut = redactText(item.output);
      if (nextOut !== item.output) ensure().output = nextOut;
    } else if (Array.isArray(item.output)) {
      var nextOutBlocks = redactBlocks(item.output, redactText);
      if (nextOutBlocks !== item.output) ensure().output = nextOutBlocks;
    }
    return copy || item;
  }
  if (item.type === 'function_call' && typeof item.arguments === 'string') {
    var nextArgs = redactText(item.arguments);
    if (nextArgs !== item.arguments) ensure().arguments = nextArgs;
    return copy || item;
  }
  if (item.type === 'custom_tool_call' && typeof item.input === 'string') {
    var nextInput = redactText(item.input);
    if (nextInput !== item.input) ensure().input = nextInput;
    return copy || item;
  }
  if (item.type === 'local_shell_call' && object(item.action) && Array.isArray(item.action.command)) {
    var cmdChanged = false;
    var nextCmd = item.action.command.map(function (part) {
      if (typeof part !== 'string') return part;
      var updated = redactText(part);
      if (updated !== part) cmdChanged = true;
      return updated;
    });
    if (cmdChanged) {
      var actionCopy = clone(item.action);
      actionCopy.command = nextCmd;
      ensure().action = actionCopy;
    }
    return copy || item;
  }
  if (item.type === 'reasoning' && Array.isArray(item.summary)) {
    var nextSummary = redactBlocks(item.summary, redactText);
    if (nextSummary !== item.summary) ensure().summary = nextSummary;
    return copy || item;
  }
  return item;
}

function redactBody(body, options) {
  var redactText = buildRedactor(options);
  if (!redactText) return { body: body, changed: false };
  var changed = false;
  var next = body;
  var ensure = function () {
    if (!changed) {
      next = clone(body);
      changed = true;
    }
    return next;
  };
  if (typeof body.instructions === 'string') {
    var nextInstructions = redactText(body.instructions);
    if (nextInstructions !== body.instructions) ensure().instructions = nextInstructions;
  }
  if (Array.isArray(body.input)) {
    var inputChanged = false;
    var nextInput = body.input.map(function (item) {
      var updated = redactItem(item, redactText);
      if (updated !== item) inputChanged = true;
      return updated;
    });
    if (inputChanged) ensure().input = nextInput;
  }
  return { body: next, changed: changed };
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = normalizeConfig(ctx && ctx.options);
    if (!options.enabled || !object(ctx) || ctx.protocol !== 'responses') return undefined;
    if (!object(ctx.provider) || options.providerIds.indexOf(ctx.provider.id) === -1) return undefined;
    if (!object(body) || !Array.isArray(body.input)) return undefined;
    var redacted = redactBody(body, options);
    var workingBody = redacted.body;
    var folded = foldResponsesInput(workingBody.input, options);
    if (!folded) {
      var stripIds = options.stripContinuationFields && (own(workingBody, 'previous_response_id') || own(workingBody, 'conversation'));
      if (!redacted.changed && !stripIds) return undefined;
      var resultOnly = redacted.changed ? workingBody : clone(workingBody);
      if (stripIds) {
        delete resultOnly.previous_response_id;
        delete resultOnly.conversation;
      }
      return resultOnly;
    }
    var result = redacted.changed ? workingBody : clone(workingBody);
    result.input = folded.input;
    delete result.previous_response_id;
    delete result.conversation;
    if (options.rotatePromptCacheKey && typeof workingBody.prompt_cache_key === 'string') {
      result.prompt_cache_key = cacheIdentity(workingBody.prompt_cache_key, folded.epoch);
    }
    return result;
  } catch (error) {
    return undefined;
  }
}
