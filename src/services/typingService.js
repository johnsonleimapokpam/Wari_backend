const redisClient = require('../config/redis');

class TypingService {
  constructor({ defaultTimeoutMs = 3000, redis = redisClient } = {}) {
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.redis = redis;
    this.timers = new Map();
    this.socketIndex = new Map();
  }

  getKey(conversationId) {
    return `conversation:${conversationId}:typing`;
  }

  clearTimer(socketId, conversationId) {
    const timerKey = `${socketId}:${conversationId}`;
    const timer = this.timers.get(timerKey);
    if (timer) clearTimeout(timer);
    this.timers.delete(timerKey);
  }

  async cleanup(conversationId, now = Date.now()) {
    const key = this.getKey(conversationId);
    const expiredSocketIds = await this.redis.zRangeByScore(key, 0, now);
    if (expiredSocketIds.length > 0) {
      await this.redis.multi()
        .zRem(key, expiredSocketIds)
        .hDel(`${key}:users`, expiredSocketIds)
        .exec();
    }
  }

  async createSnapshot(conversationId) {
    const key = this.getKey(conversationId);
    await this.cleanup(conversationId);
    const socketIds = await this.redis.zRange(key, 0, -1);
    const userIds = socketIds.length > 0
      ? await this.redis.hmGet(`${key}:users`, socketIds)
      : [];
    const users = new Map();

    socketIds.forEach((socketId, index) => {
      const userId = userIds[index];
      if (!userId) return;
      const entry = users.get(userId) || { count: 0 };
      entry.count += 1;
      users.set(userId, entry);
    });

    const activeTypingUsers = Array.from(users.entries()).map(([userId, entry]) => ({
      userId,
      activeConnectionsCount: entry.count
    }));

    return {
      conversationId,
      activeTypingUsers,
      activeTypingUsersCount: activeTypingUsers.length
    };
  }

  async startTyping({ conversationId, userId, socketId, timeoutMs, onTimeout }) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : this.defaultTimeoutMs;
    const key = this.getKey(conversationId);
    const wasTyping = (await this.redis.zScore(key, socketId)) !== null;
    const expiresAt = Date.now() + effectiveTimeoutMs;

    await this.cleanup(conversationId);
    await this.redis.multi()
      .zAdd(key, { score: expiresAt, value: socketId })
      .hSet(`${key}:users`, socketId, userId)
      .exec();

    this.clearTimer(socketId, conversationId);
    const timer = setTimeout(async () => {
      const result = await this.stopTyping({
        conversationId,
        userId,
        socketId,
        reason: 'timeout'
      });
      if (result.stoppedTyping && typeof onTimeout === 'function') onTimeout(result);
    }, effectiveTimeoutMs);
    this.timers.set(`${socketId}:${conversationId}`, timer);

    if (!this.socketIndex.has(socketId)) this.socketIndex.set(socketId, new Map());
    this.socketIndex.get(socketId).set(conversationId, userId);

    return {
      snapshot: await this.createSnapshot(conversationId),
      startedTyping: !wasTyping,
      alreadyTyping: wasTyping
    };
  }

  async stopTyping({ conversationId, userId, socketId, reason = 'manual' }) {
    const key = this.getKey(conversationId);
    const storedUserId = await this.redis.hGet(`${key}:users`, socketId);
    if (!storedUserId || storedUserId !== userId) {
      return {
        snapshot: await this.createSnapshot(conversationId),
        stoppedTyping: false,
        reason
      };
    }

    this.clearTimer(socketId, conversationId);
    await this.redis.multi()
      .zRem(key, socketId)
      .hDel(`${key}:users`, socketId)
      .exec();

    const socketConversationMap = this.socketIndex.get(socketId);
    socketConversationMap?.delete(conversationId);
    if (socketConversationMap?.size === 0) this.socketIndex.delete(socketId);

    return {
      snapshot: await this.createSnapshot(conversationId),
      stoppedTyping: true,
      reason
    };
  }

  async clearSocket(socketId) {
    const socketConversationMap = this.socketIndex.get(socketId);
    const stoppedConversations = [];
    if (!socketConversationMap) return stoppedConversations;

    for (const [conversationId, userId] of socketConversationMap.entries()) {
      const result = await this.stopTyping({
        conversationId,
        userId,
        socketId,
        reason: 'disconnect'
      });
      if (result.stoppedTyping) stoppedConversations.push({ conversationId, snapshot: result.snapshot });
    }

    this.socketIndex.delete(socketId);
    return stoppedConversations;
  }
}

const typingService = new TypingService();

module.exports = typingService;
module.exports.TypingService = TypingService;
