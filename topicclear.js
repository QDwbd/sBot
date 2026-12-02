const TOKEN = ENV_BOT_TOKEN;
const WEBHOOK = '/endpoint';
const SECRET = ENV_BOT_SECRET;
const ADMIN_UID = Number(ENV_ADMIN_UID);
const GROUP_CHAT_ID = Number(ENV_GROUP_CHAT_ID);
const ADMIN_ID = Number.isFinite(ADMIN_UID) ? ADMIN_UID : null;
const GROUP_ID = Number.isFinite(GROUP_CHAT_ID) ? GROUP_CHAT_ID : null;
const startMsgUrl = 'https://raw.githubusercontent.com/QDwbd/sBot/main/data/startMessage.md';
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_MESSAGE_LEN = 4096;
const MAX_TOPIC_LEN = 128;

function apiUrl(methodName, params = null) {
  let query = '';
  if (params) {
    query = '?' + new URLSearchParams(params).toString();
  }
  return `https://api.telegram.org/bot${TOKEN}/${methodName}${query}`;
}
async function requestTelegram(methodName, body, params = null) {
  try {
    const res = await fetch(apiUrl(methodName, params), body);
    const data = await res.json().catch(() => null);
    if (data && typeof data === 'object') return data;
    return { ok: false, description: 'Telegram returned non-JSON response' };
  } catch (err) {
    console.error('requestTelegram failed:', methodName, err);
    return { ok: false, description: String(err && err.message || err) };
  }
}
function makeReqBody(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
function sendMessage(msg = {}) {
  return requestTelegram('sendMessage', makeReqBody(msg));
}
function copyMessage(msg = {}) {
  return requestTelegram('copyMessage', makeReqBody(msg));
}
function forwardMessage(msg = {}) {
  return requestTelegram('forwardMessage', makeReqBody(msg));
}
function createForumTopic(chat_id, name) {
  return requestTelegram('createForumTopic', makeReqBody({ chat_id, name }));
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- KV helpers: always store JSON, so get({type:'json'}) is reliable ----
async function kvGet(key) {
  try {
    return await sBot.get(key, { type: 'json' });
  } catch (err) {
    console.error('KV get failed:', key, err);
    return null;
  }
}
async function kvPut(key, value) {
  try {
    await sBot.put(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.error('KV put failed:', key, err);
    return false;
  }
}
async function kvDelete(key) {
  try {
    await sBot.delete(key);
  } catch (err) {
    console.error('KV delete failed:', key, err);
  }
}

// ---- display-name / topic helpers ----
function getDisplayName(from) {
  if (!from) return '未知用户';
  const name = from.first_name && from.last_name
    ? from.first_name + ' ' + from.last_name
    : from.first_name || '未知用户';
  return String(name).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim() || '未知用户';
}
function getUserHandle(from) {
  return (from && from.username) ? String(from.username) : '';
}
// Inside backticks only ` and \ can break Markdown; strip them (and control chars).
function escapeForBackticks(s) {
  return String(s || '').replace(/[`\\]/g, '').replace(/[\u0000-\u001f\u007f]/g, '');
}
function sanitizeTopicName(name, userID, handle) {
  const clean = String(name || '未知用户').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() || '未知用户';
  const suffix = '-' + userID + '-' + handle;
  const budget = Math.max(10, MAX_TOPIC_LEN - suffix.length);
  return clean.slice(0, budget);
}
function buildTopicTitle(from) {
  const display = getDisplayName(from);
  const handle = getUserHandle(from);
  return sanitizeTopicName(display, from.id, handle) + '-' + from.id + '-' + handle;
}
async function createTopicForUser(from) {
  const topicTitle = buildTopicTitle(from);
  const createRes = await createForumTopic(GROUP_ID, topicTitle);
  if (!createRes || !createRes.ok || !createRes.result) {
    console.error('创建话题失败:', createRes);
    return null;
  }
  const topicID = createRes.result.message_thread_id;
  await kvPut('topic-for-' + from.id, topicID);
  await kvPut('topic-to-user-' + topicID, from.id);
  return topicID;
}
async function getOrCreateTopic(from) {
  let topicID = await kvGet('topic-for-' + from.id);
  if (topicID) {
    const existUser = await kvGet('topic-to-user-' + topicID);
    if (!existUser) await kvPut('topic-to-user-' + topicID, from.id);
    return topicID;
  }
  return await createTopicForUser(from);
}

// ---- command parsing: /ban, /ban@bot, /ban <arg> all match; /broadcast@bot too ----
function parseCommand(text) {
  if (!text) return null;
  const first = String(text).trim().split(/\s+/)[0] || '';
  if (!first.startsWith('/')) return null;
  const cmd = first.split('@')[0].toLowerCase();
  return { cmd, rest: String(text).trim().slice(first.length).trim() };
}
function isCommand(text, name) {
  const parsed = parseCommand(text);
  return parsed && parsed.cmd === name;
}

// ---- rate limit: 20/min per private user, KV bucket, fail open on KV error ----
async function checkRateLimit(userID) {
  try {
    const bucket = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS);
    const key = 'rl-' + userID + '-' + bucket;
    const count = (await kvGet(key)) || 0;
    if (count >= RATE_LIMIT_MAX) return false;
    await sBot.put(key, JSON.stringify(count + 1), { expirationTtl: 70 });
    return true;
  } catch (err) {
    console.error('rate limit check failed, allowing:', err);
    return true;
  }
}

addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.pathname === WEBHOOK) {
    event.respondWith(handleWebhook(event));
  } else {
    event.respondWith(new Response('No handler for this request'));
  }
});
async function handleWebhook(event) {
  if (event.request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }
  // Fail closed: no SECRET configured -> nothing is accepted.
  if (!SECRET || event.request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== SECRET) {
    return new Response('Unauthorized', { status: 403 });
  }
  let update;
  try {
    update = await event.request.json();
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  event.waitUntil(onUpdate(update).catch((err) => console.error('onUpdate failed:', err)));
  return new Response('Ok');
}
async function onUpdate(update) {
  if (!update || typeof update !== 'object') return;
  if (update.message) {
    await onMessage(update.message);
  }
  if (update.edited_message) {
    await onEditedMessage(update.edited_message);
  }
}

async function onMessage(message) {
  if (!message || !message.from || typeof message.from.id !== 'number' || !message.chat) return;
  if (message.from.is_bot) return;
  const userID = message.from.id;
  const isAdmin = ADMIN_ID !== null && userID === ADMIN_ID;
  const isGroup = message.chat.id === GROUP_ID;
  const inTopic = isGroup && !!message.message_thread_id;

  // ---- /clear: untouched, exactly as before ----
  if (userID === ADMIN_UID && message.text) {
    const lowerText = message.text.trim().toLowerCase();
    if (lowerText === '/clear') {
      await clearAllKVData();
      return sendMessage({ chat_id: ADMIN_UID, text: '已清除所有数据。' });
    }
    if (isCommand(message.text, '/broadcast')) {
      const content = (parseCommand(message.text).rest || '');
      if (!content) {
        return sendMessage({ chat_id: message.chat.id, text: '用法：/broadcast 要广播的内容' });
      }
      return await broadcastToAll(content);
    }
  }

  // ---- /ban / /unban: admin only, in a group topic; accept @bot suffix ----
  if (inTopic && isAdmin && message.text) {
    const parsed = parseCommand(message.text);
    if (parsed && (parsed.cmd === '/ban' || parsed.cmd === '/unban')) {
      const topicID = message.message_thread_id;
      const targetUserID = await kvGet('topic-to-user-' + topicID);
      if (!targetUserID) {
        await sendMessage({
          chat_id: GROUP_ID,
          message_thread_id: topicID,
          text: '该话题没有绑定用户，无法执行操作。',
        });
        return;
      }
      if (parsed.cmd === '/ban') {
        await kvPut('blacklist-' + targetUserID, true);
        await sendMessage({
          chat_id: GROUP_ID,
          message_thread_id: topicID,
          text: '用户 ' + targetUserID + ' 已被拉黑。',
        });
      } else {
        await kvDelete('blacklist-' + targetUserID);
        await sendMessage({
          chat_id: GROUP_ID,
          message_thread_id: topicID,
          text: '用户 ' + targetUserID + ' 已被解除拉黑。',
        });
      }
      return;
    }
  }

  // ---- private-only flows below; group messages from non-admins are ignored silently ----
  if (message.chat.type !== 'private') {
    if (isGroup && isAdmin && message.message_thread_id) {
      await handleAdminMessageInTopic(message);
    }
    return;
  }

  // Blacklist: private only, so the notice never leaks into the group.
  const isBlacklisted = await kvGet('blacklist-' + userID);
  if (isBlacklisted) {
    await sendMessage({
      chat_id: message.chat.id,
      text: '你已被拉黑。',
    });
    return;
  }

  // Rate limit: private non-admin users only.
  if (!isAdmin) {
    const allowed = await checkRateLimit(userID);
    if (!allowed) {
      // Warn once per minute bucket, then stay silent to avoid spam.
      const bucket = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS);
      const warnedKey = 'rl-warned-' + userID + '-' + bucket;
      if (!(await kvGet(warnedKey))) {
        try { await sBot.put(warnedKey, JSON.stringify(true), { expirationTtl: 70 }); } catch {}
        await sendMessage({ chat_id: message.chat.id, text: '发送太频繁，请稍后再试。' });
      }
      return;
    }
  }

  if (message.text && (isCommand(message.text, '/begin') || isCommand(message.text, '/start') || isCommand(message.text, '/help'))) {
    return await handleStartCommand(message);
  }
  if (message.text && /配置文件|aimi配置/i.test(message.text)) {
    const res = await sendMessage({
      chat_id: message.chat.id,
      text: '[AiMi配置](https://raw.githubusercontent.com/QDwbd/srule/refs/heads/main/s.conf)',
      parse_mode: 'Markdown',
    });
    if (!res.ok) {
      await sendMessage({
        chat_id: message.chat.id,
        text: 'AiMi配置：https://raw.githubusercontent.com/QDwbd/srule/refs/heads/main/s.conf',
      });
    }
    return;
  }
  await handlePrivateMessage(message);
}

async function clearAllKVData() {
  const namespace = sBot;
  const keys = await namespace.list();
  for (const key of keys.keys) {
    await namespace.delete(key.name);
  }
}

async function broadcastToAll(text) {
  // Chunk >4096 chars: Telegram sendMessage rejects longer text for everyone.
  const chunks = [];
  for (let i = 0; i < text.length; i += MAX_MESSAGE_LEN) {
    chunks.push(text.slice(i, i + MAX_MESSAGE_LEN));
  }
  // Paginated KV list: the old single list() stopped at 1000 keys.
  const uids = [];
  let cursor = undefined;
  do {
    const page = await sBot.list({ prefix: 'topic-for-', cursor });
    for (const key of page.keys || []) {
      const uid = Number(String(key.name).replace('topic-for-', ''));
      if (Number.isFinite(uid)) uids.push(uid);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  let ok = 0;
  const failed = [];
  for (const uid of uids) {
    let sent = false;
    try {
      for (const chunk of chunks) {
        const res = await sendMessage({ chat_id: uid, text: chunk });
        if (!res.ok) throw new Error(res.description || 'send failed');
        await sleep(40);
      }
      sent = true;
    } catch (e) {
      console.error('broadcast failed for', uid, e);
    }
    if (sent) ok++;
    else failed.push(uid);
  }
  return sendMessage({
    chat_id: ADMIN_UID,
    text: '广播完成：成功 ' + ok + '/' + uids.length + (failed.length ? '，失败：' + failed.join(', ') : ''),
  });
}

async function fetchStartMessage() {
  try {
    const response = await fetch(startMsgUrl, { cf: { cacheTtl: 600 } });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.text();
  } catch (error) {
    console.error('Error fetching start message:', error);
    return null;
  }
}
async function handleStartCommand(message) {
  const userID = message.from.id;
  const display = getDisplayName(message.from);
  const handle = getUserHandle(message.from);

  // Create the topic first: if this fails, do NOT send the welcome as if it worked.
  let topicID = null;
  try {
    topicID = await getOrCreateTopic(message.from);
  } catch (err) {
    console.error('创建或验证话题失败:', err);
  }
  if (!topicID) {
    return sendMessage({
      chat_id: message.chat.id,
      text: '创建会话话题失败，请稍后再试。',
    });
  }

  let startMsg = await fetchStartMessage();
  if (startMsg === null) {
    startMsg = '欢迎使用，有事直接说！';
  }
  startMsg = startMsg
    .replace(/{{username}}/g, '`' + escapeForBackticks(display) + '`')
    .replace(/{{user_id}}/g, '`' + userID + '`')
    .replace(/{{user}}/g, handle);
  if (!handle) {
    // Template has [{{user}}](https://t.me/{{user}}); empty handle would make a broken link.
    startMsg = startMsg.replace(/\[[^\]]*\]\(https:\/\/t\.me\/\)/g, '无');
  }
  const res = await sendMessage({
    chat_id: message.chat.id,
    text: startMsg,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[{ text: 'AiMi的github', url: 'https://github.com/QDwbd' }]]
    }
  });
  if (!res.ok) {
    // Markdown parse failure (e.g. template content) -> retry as plain text.
    await sendMessage({
      chat_id: message.chat.id,
      text: startMsg,
      reply_markup: {
        inline_keyboard: [[{ text: 'AiMi的github', url: 'https://github.com/QDwbd' }]]
      }
    });
  }
}

async function handlePrivateMessage(message) {
  const userID = message.from.id;
  try {
    let topicID = await kvGet('topic-for-' + userID);
    if (!topicID) {
      await sendMessage({
        chat_id: userID,
        text: '您还未发送 /begin ，请先发送该命令以创建会话话题。',
      });
      return;
    }
    const existUser = await kvGet('topic-to-user-' + topicID);
    if (!existUser) {
      await kvPut('topic-to-user-' + topicID, userID);
    }
    let forwardRes = await forwardMessage({
      chat_id: GROUP_ID,
      from_chat_id: userID,
      message_id: message.message_id,
      message_thread_id: topicID,
    });
    if (!forwardRes.ok && /thread|topic/i.test(forwardRes.description || '')) {
      // Topic was deleted / closed: recreate once and retry, instead of
      // sending a '.' probe message on every /begin like the old isTopicValid().
      const newTopicID = await createTopicForUser(message.from);
      if (newTopicID) {
        topicID = newTopicID;
        forwardRes = await forwardMessage({
          chat_id: GROUP_ID,
          from_chat_id: userID,
          message_id: message.message_id,
          message_thread_id: newTopicID,
        });
      }
    }
    if (forwardRes.ok) {
      await kvPut('msg-map-' + forwardRes.result.message_id, userID);
      await kvPut('edit-user2group-' + message.message_id, { g: forwardRes.result.message_id, t: topicID });
    } else {
      console.error('转发消息失败:', forwardRes);
      await sendMessage({ chat_id: userID, text: '转发失败，请稍后再试。' });
    }
  } catch (err) {
    console.error('转发消息失败:', err);
    await sendMessage({ chat_id: userID, text: '机器人内部错误，稍后再试。' });
  }
}

async function handleAdminMessageInTopic(message) {
  const topicID = message.message_thread_id;
  if (!topicID) return;
  const userID = await kvGet('topic-to-user-' + topicID);
  if (!userID) return;
  const res = await copyMessage({
    chat_id: userID,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
  });
  if (res.ok) {
    await kvPut('map-group2user-' + message.message_id, res.result.message_id);
  } else {
    console.error('管理员回复发送失败:', res);
    await sendMessage({
      chat_id: GROUP_ID,
      message_thread_id: topicID,
      text: '发送失败，用户可能已屏蔽机器人。',
    });
  }
}

async function onEditedMessage(message) {
  if (!message || !message.from || message.from.is_bot || !message.chat) return;
  // User edited in private -> sync to the group topic.
  if (message.chat.type === 'private') {
    const mapping = await kvGet('edit-user2group-' + message.message_id);
    if (!mapping || !mapping.g) return;
    if (message.text) {
      await requestTelegram('editMessageText', makeReqBody({
        chat_id: GROUP_ID,
        message_id: mapping.g,
        text: message.text,
      }));
    } else if (message.caption) {
      await requestTelegram('editMessageCaption', makeReqBody({
        chat_id: GROUP_ID,
        message_id: mapping.g,
        caption: message.caption,
      }));
    }
    return;
  }
  // Admin edited in a group topic -> sync to the user.
  if (message.chat.id !== GROUP_ID || !message.message_thread_id) return;
  if (message.from.id !== ADMIN_ID) return;
  const userMsgId = await kvGet('map-group2user-' + message.message_id);
  if (!userMsgId) return;
  const userID = await kvGet('topic-to-user-' + message.message_thread_id);
  if (!userID) return;
  if (message.text) {
    await requestTelegram('editMessageText', makeReqBody({
      chat_id: userID,
      message_id: userMsgId,
      text: message.text,
    }));
  } else if (message.caption) {
    await requestTelegram('editMessageCaption', makeReqBody({
      chat_id: userID,
      message_id: userMsgId,
      caption: message.caption,
    }));
  }
}
