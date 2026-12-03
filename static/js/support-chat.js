document.addEventListener('DOMContentLoaded', () => {
    const root = document.getElementById('support-chat');
    if (!root) return;

    const launcherBtn = document.getElementById('support-chat-launcher');
    const closeBtn = document.getElementById('support-chat-close');
    const reconnectBtn = document.getElementById('support-chat-reconnect');
    const messagesEl = document.getElementById('support-chat-messages');
    const typingEl = document.getElementById('support-chat-typing');
    const typingTextEl = document.getElementById('support-chat-typing-text');
    const formEl = document.getElementById('support-chat-form');
    const inputEl = document.getElementById('support-chat-input');
    const sendBtn = document.getElementById('support-chat-send');
    const statusTextEl = document.getElementById('support-chat-status-text');
    const identityEl = document.getElementById('support-chat-identity');
    const badgeEl = document.getElementById('support-chat-badge');
    const statusDots = root.querySelectorAll('.support-chat__status-dot');

    const djangoUsername = (root.dataset.username || '').trim();
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost = window.location.hostname || 'localhost';
    const wsUrl = root.dataset.wsUrl || `${wsProtocol}//${wsHost}:8080`;

    let socket = null;
    let myUserId = null;
    let myUserName = '';
    let isOpen = false;
    let unreadCount = 0;
    let isCurrentlyTyping = false;
    let typingTimeoutId = null;
    let reconnectTimerId = null;
    let reconnectAttempts = 0;
    let hasShownOfflineNotice = false;

    const TYPING_IDLE_MS = 2000;
    const MAX_RECONNECT_DELAY_MS = 10000;

    function setConnectionStatus(state, onlineCount = null) {
        statusDots.forEach((dot) => {
            dot.classList.remove('support-chat__status-dot--online', 'support-chat__status-dot--offline');
            if (state === 'online') {
                dot.classList.add('support-chat__status-dot--online');
            } else if (state === 'offline') {
                dot.classList.add('support-chat__status-dot--offline');
            }
        });

        if (state === 'online') {
            const onlinePart = typeof onlineCount === 'number' ? ` • В сети: ${onlineCount}` : '';
            statusTextEl.textContent = `Онлайн${onlinePart}`;
            reconnectBtn.hidden = true;
            inputEl.disabled = false;
            updateSendButtonState();
        } else if (state === 'connecting') {
            statusTextEl.textContent = 'Подключение к серверу...';
            reconnectBtn.hidden = true;
            inputEl.disabled = true;
            sendBtn.disabled = true;
        } else {
            statusTextEl.textContent = 'Нет соединения (порт 8080)';
            reconnectBtn.hidden = false;
            inputEl.disabled = true;
            sendBtn.disabled = true;
        }
    }

    function updateSendButtonState() {
        const isConnected = socket && socket.readyState === WebSocket.OPEN;
        sendBtn.disabled = !isConnected || !inputEl.value.trim();
    }

    function updateUnreadBadge() {
        if (unreadCount > 0 && !isOpen) {
            badgeEl.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
            badgeEl.hidden = false;
        } else {
            badgeEl.hidden = true;
        }
    }

    function scrollToBottom() {
        messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function renderSystemMessage(text, timestamp) {
        const item = document.createElement('div');
        item.className = 'support-chat__system';

        const textSpan = document.createElement('span');
        textSpan.textContent = text;
        item.appendChild(textSpan);

        if (timestamp) {
            const timeSpan = document.createElement('span');
            timeSpan.className = 'support-chat__system-time';
            timeSpan.textContent = timestamp;
            item.appendChild(timeSpan);
        }

        messagesEl.appendChild(item);
        scrollToBottom();
    }

    function renderChatMessage(msg) {
        const isOwn = myUserId !== null && msg.userId === myUserId;

        const wrapper = document.createElement('div');
        wrapper.className = isOwn
            ? 'support-chat__message support-chat__message--own'
            : 'support-chat__message';

        const senderEl = document.createElement('div');
        senderEl.className = 'support-chat__sender';
        senderEl.textContent = isOwn ? `Вы (${msg.userName})` : msg.userName;

        const bubbleEl = document.createElement('div');
        bubbleEl.className = 'support-chat__bubble';
        bubbleEl.textContent = msg.text;

        const timeEl = document.createElement('div');
        timeEl.className = 'support-chat__time';
        timeEl.textContent = msg.timestamp || '';

        wrapper.appendChild(senderEl);
        wrapper.appendChild(bubbleEl);
        wrapper.appendChild(timeEl);

        messagesEl.appendChild(wrapper);
        scrollToBottom();

        if (!isOpen && !isOwn) {
            unreadCount += 1;
            updateUnreadBadge();
        }
    }

    function renderTypingIndicator(users) {
        const others = Array.isArray(users)
            ? users.filter((u) => u && u.id !== myUserId)
            : [];

        if (others.length === 0) {
            typingEl.classList.remove('support-chat__typing--visible');
            typingTextEl.textContent = '';
            return;
        }

        let label = '';
        if (others.length === 1) {
            label = `${others[0].name} печатает...`;
        } else if (others.length === 2) {
            label = `${others[0].name} и ${others[1].name} печатают...`;
        } else {
            label = `${others[0].name}, ${others[1].name} и ещё ${others.length - 2} печатают...`;
        }

        typingTextEl.textContent = label;
        typingEl.classList.add('support-chat__typing--visible');
    }

    function sendTypingState(isTyping) {
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        if (isCurrentlyTyping === isTyping) return;

        isCurrentlyTyping = isTyping;
        socket.send(JSON.stringify({
            type: 'typing',
            isTyping,
        }));
    }

    function stopTyping() {
        if (typingTimeoutId) {
            clearTimeout(typingTimeoutId);
            typingTimeoutId = null;
        }
        sendTypingState(false);
    }

    function openChat() {
        isOpen = true;
        root.classList.add('support-chat--open');
        launcherBtn.setAttribute('aria-expanded', 'true');
        unreadCount = 0;
        updateUnreadBadge();
        scrollToBottom();

        if (!inputEl.disabled) {
            setTimeout(() => inputEl.focus(), 120);
        }
    }

    function closeChat() {
        isOpen = false;
        root.classList.remove('support-chat--open');
        launcherBtn.setAttribute('aria-expanded', 'false');
        stopTyping();
    }

    function toggleChat() {
        if (isOpen) {
            closeChat();
        } else {
            openChat();
        }
    }

    function scheduleReconnect() {
        if (reconnectTimerId) return;
        reconnectAttempts += 1;
        const delay = Math.min(2000 * reconnectAttempts, MAX_RECONNECT_DELAY_MS);
        reconnectTimerId = setTimeout(() => {
            reconnectTimerId = null;
            connect();
        }, delay);
    }

    function connect() {
        if (reconnectTimerId) {
            clearTimeout(reconnectTimerId);
            reconnectTimerId = null;
        }

        if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
            return;
        }

        setConnectionStatus('connecting');

        try {
            socket = new WebSocket(wsUrl);
        } catch (err) {
            console.error('Не удалось создать WebSocket:', err);
            setConnectionStatus('offline');
            scheduleReconnect();
            return;
        }

        socket.addEventListener('open', () => {
            reconnectAttempts = 0;
            hasShownOfflineNotice = false;
            socket.send(JSON.stringify({
                type: 'join',
                username: djangoUsername,
            }));
        });

        socket.addEventListener('message', (event) => {
            let data;
            try {
                data = JSON.parse(event.data);
            } catch {
                return;
            }

            if (data.type === 'welcome') {
                myUserId = data.userId;
                myUserName = data.userName || `Пользователь ${data.userNumber}`;
                identityEl.textContent = `Вы: ${myUserName}`;
                setConnectionStatus('online', data.onlineCount);

                messagesEl.innerHTML = '';
                if (Array.isArray(data.history)) {
                    data.history.forEach((entry) => {
                        if (entry.type === 'system') {
                            renderSystemMessage(entry.text, entry.timestamp);
                        } else if (entry.type === 'message') {
                            renderChatMessage(entry);
                        }
                    });
                }

                renderTypingIndicator(data.typingUsers || []);
                return;
            }

            if (data.type === 'system') {
                if (typeof data.onlineCount === 'number') {
                    setConnectionStatus('online', data.onlineCount);
                }
                renderSystemMessage(data.text, data.timestamp);
                return;
            }

            if (data.type === 'message') {
                renderChatMessage(data);
                return;
            }

            if (data.type === 'typing') {
                renderTypingIndicator(data.users || []);
            }
        });

        socket.addEventListener('close', () => {
            stopTyping();
            renderTypingIndicator([]);
            setConnectionStatus('offline');
            if (!hasShownOfflineNotice) {
                hasShownOfflineNotice = true;
                renderSystemMessage('Нет подключения к WebSocket-серверу (порт 8080). Запустите ws-server.', '');
            }
            scheduleReconnect();
        });

        socket.addEventListener('error', () => {
            // Состояние обновится в обработчике close
        });
    }

    launcherBtn.addEventListener('click', toggleChat);
    closeBtn.addEventListener('click', closeChat);
    reconnectBtn.addEventListener('click', () => {
        reconnectAttempts = 0;
        connect();
    });

    document.querySelectorAll('[data-open-support-chat]').forEach((trigger) => {
        trigger.addEventListener('click', (e) => {
            e.preventDefault();
            openChat();
        });
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen) {
            closeChat();
        }
    });

    inputEl.addEventListener('input', () => {
        updateSendButtonState();

        if (!socket || socket.readyState !== WebSocket.OPEN) return;

        if (inputEl.value.trim().length > 0) {
            sendTypingState(true);
            if (typingTimeoutId) clearTimeout(typingTimeoutId);
            typingTimeoutId = setTimeout(() => {
                typingTimeoutId = null;
                sendTypingState(false);
            }, TYPING_IDLE_MS);
        } else {
            stopTyping();
        }
    });

    inputEl.addEventListener('blur', () => {
        stopTyping();
    });

    formEl.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = inputEl.value.trim();
        if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;

        stopTyping();
        socket.send(JSON.stringify({
            type: 'message',
            text,
        }));

        inputEl.value = '';
        updateSendButtonState();
        inputEl.focus();
    });

    window.addEventListener('beforeunload', () => {
        if (socket && socket.readyState === WebSocket.OPEN) {
            stopTyping();
            socket.close();
        }
    });

    // Подключаемся сразу при загрузке страницы, чтобы работали уведомления и учёт участников
    connect();
});
