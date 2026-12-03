const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.WS_PORT) || 8080;
const MAX_HISTORY = 50;

const wss = new WebSocketServer({ port: PORT });

let nextUserNumber = 1;
let nextMessageId = 1;

// Map<WebSocket, { id: number, number: number, name: string, label: string, joined: boolean }>
const clients = new Map();
// Set<number> — IDs of users currently typing
const typingUserIds = new Set();
// In-memory recent chat history (regular + service messages)
const messageHistory = [];

function formatTime(date = new Date()) {
    return date.toLocaleTimeString('ru-RU', {
        hour: '2-digit',
        minute: '2-digit',
    });
}

function buildUserLabel(userNumber, customName) {
    const clean = typeof customName === 'string' ? customName.trim().slice(0, 40) : '';
    if (clean) {
        return `Пользователь ${userNumber} (${clean})`;
    }
    return `Пользователь ${userNumber}`;
}

function getOnlineCount() {
    let count = 0;
    for (const [ws, info] of clients.entries()) {
        if (ws.readyState === WebSocket.OPEN && info.joined) {
            count += 1;
        }
    }
    return count;
}

function getTypingUsersList() {
    const list = [];
    for (const info of clients.values()) {
        if (typingUserIds.has(info.id) && info.joined) {
            list.push({ id: info.id, name: info.label });
        }
    }
    return list;
}

function pushHistory(entry) {
    messageHistory.push(entry);
    if (messageHistory.length > MAX_HISTORY) {
        messageHistory.shift();
    }
}

function sendJson(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
    }
}

function broadcast(payload, excludeWs = null) {
    const raw = JSON.stringify(payload);
    for (const [clientWs, info] of clients.entries()) {
        if (clientWs !== excludeWs && clientWs.readyState === WebSocket.OPEN && info.joined) {
            clientWs.send(raw);
        }
    }
}

function broadcastTyping() {
    broadcast({
        type: 'typing',
        users: getTypingUsersList(),
    });
}

function finalizeJoin(ws, customName = '') {
    const info = clients.get(ws);
    if (!info || info.joined) return;

    info.name = typeof customName === 'string' ? customName.trim().slice(0, 40) : '';
    info.label = buildUserLabel(info.number, info.name);
    info.joined = true;

    const onlineCount = getOnlineCount();

    // Send personal welcome payload with assigned user info & recent history
    sendJson(ws, {
        type: 'welcome',
        userId: info.id,
        userNumber: info.number,
        userName: info.label,
        onlineCount,
        history: messageHistory,
        typingUsers: getTypingUsersList(),
    });

    // Service message: «Пользователь N вошёл в чат»
    const joinEvent = {
        type: 'system',
        action: 'join',
        userId: info.id,
        userName: info.label,
        text: `${info.label} вошёл в чат`,
        timestamp: formatTime(),
        onlineCount,
    };

    pushHistory(joinEvent);
    broadcast(joinEvent);

    console.log(`[+] ${info.label} подключился (онлайн: ${onlineCount})`);
}

wss.on('connection', (ws) => {
    const userNumber = nextUserNumber++;
    const info = {
        id: userNumber,
        number: userNumber,
        name: '',
        label: buildUserLabel(userNumber, ''),
        joined: false,
    };
    clients.set(ws, info);

    // Fallback: if a raw WebSocket client connects without sending a "join" handshake within 400ms,
    // automatically finalize join as «Пользователь N».
    const autoJoinTimer = setTimeout(() => {
        if (clients.has(ws) && !info.joined) {
            finalizeJoin(ws, '');
        }
    }, 400);

    ws.on('message', (rawData) => {
        let data;
        try {
            data = JSON.parse(rawData.toString('utf8'));
        } catch {
            // Support plain text messages from basic WebSocket test clients
            const plainText = rawData.toString('utf8').trim();
            if (!plainText) return;
            data = { type: 'message', text: plainText };
        }

        if (!data || typeof data !== 'object') return;

        if (data.type === 'join') {
            clearTimeout(autoJoinTimer);
            finalizeJoin(ws, data.username || '');
            return;
        }

        // Ensure client is marked as joined before processing chat actions
        if (!info.joined) {
            clearTimeout(autoJoinTimer);
            finalizeJoin(ws, data.username || '');
        }

        if (data.type === 'message') {
            const text = typeof data.text === 'string' ? data.text.trim() : '';
            if (!text) return;

            const safeText = text.slice(0, 1000);

            // Clear typing state for sender once message is sent
            if (typingUserIds.delete(info.id)) {
                broadcastTyping();
            }

            const chatMessage = {
                type: 'message',
                id: nextMessageId++,
                userId: info.id,
                userName: info.label,
                text: safeText,
                timestamp: formatTime(),
            };

            pushHistory(chatMessage);
            broadcast(chatMessage);

            console.log(`[msg] ${info.label}: ${safeText}`);
            return;
        }

        if (data.type === 'typing') {
            const isTyping = Boolean(data.isTyping);
            const changed = isTyping
                ? !typingUserIds.has(info.id) && (typingUserIds.add(info.id), true)
                : typingUserIds.delete(info.id);

            if (changed) {
                broadcastTyping();
            }
        }
    });

    ws.on('close', () => {
        clearTimeout(autoJoinTimer);
        const disconnected = clients.get(ws);
        clients.delete(ws);

        if (!disconnected || !disconnected.joined) return;

        const wasTyping = typingUserIds.delete(disconnected.id);
        const onlineCount = getOnlineCount();

        if (wasTyping) {
            broadcastTyping();
        }

        // Service message: «Пользователь N покинул чат»
        const leaveEvent = {
            type: 'system',
            action: 'leave',
            userId: disconnected.id,
            userName: disconnected.label,
            text: `${disconnected.label} покинул чат`,
            timestamp: formatTime(),
            onlineCount,
        };

        pushHistory(leaveEvent);
        broadcast(leaveEvent);

        console.log(`[-] ${disconnected.label} отключился (онлайн: ${onlineCount})`);
    });

    ws.on('error', (err) => {
        console.error(`[err] Ошибка соединения (${info.label}):`, err.message);
    });
});

wss.on('listening', () => {
    console.log(`WebSocket-сервер службы поддержки Aeterna запущен на ws://localhost:${PORT}`);
});

wss.on('error', (err) => {
    console.error('Ошибка WebSocket-сервера:', err.message);
});
