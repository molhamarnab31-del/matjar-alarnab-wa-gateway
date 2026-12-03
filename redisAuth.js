import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

/**
 * Upstash Redis Baileys auth state with isolated prefix (`matjar_alarnab:`).
 */
export async function useRedisAuthState(
  upstashUrl,
  upstashToken,
  prefix = 'matjar_alarnab:'
) {
  const cleanUrl = upstashUrl.replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${upstashToken}`,
    'Content-Type': 'application/json',
  };

  async function pipeline(commands) {
    if (!commands.length) return [];
    const res = await fetch(`${cleanUrl}/pipeline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(commands),
    });
    return res.json();
  }

  async function readData(key) {
    try {
      const res = await fetch(
        `${cleanUrl}/get/${encodeURIComponent(prefix + key)}`,
        { headers: { Authorization: `Bearer ${upstashToken}` } }
      );
      const data = await res.json();
      if (!data || !data.result) return null;
      return JSON.parse(data.result, BufferJSON.reviver);
    } catch (err) {
      console.error('Redis readData error:', key, err.message);
      return null;
    }
  }

  async function writeData(key, data) {
    try {
      const val = JSON.stringify(data, BufferJSON.replacer);
      await fetch(cleanUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(['SET', prefix + key, val]),
      });
    } catch (err) {
      console.error('Redis writeData error:', key, err.message);
    }
  }

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids.length) return data;
          try {
            const cmds = ids.map((id) => ['GET', `${prefix}${type}-${id}`]);
            const results = await pipeline(cmds);
            ids.forEach((id, idx) => {
              let value = results[idx]?.result;
              if (value) {
                value = JSON.parse(value, BufferJSON.reviver);
                if (type === 'app-state-sync-key' && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                data[id] = value;
              }
            });
          } catch (err) {
            console.error('Redis keys.get error:', err.message);
          }
          return data;
        },
        set: async (data) => {
          const cmds = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${prefix}${category}-${id}`;
              if (value) {
                cmds.push([
                  'SET',
                  key,
                  JSON.stringify(value, BufferJSON.replacer),
                ]);
              } else {
                cmds.push(['DEL', key]);
              }
            }
          }
          try {
            if (cmds.length) await pipeline(cmds);
          } catch (err) {
            console.error('Redis keys.set error:', err.message);
          }
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
    clearAll: async () => {
      try {
        const res = await fetch(
          `${cleanUrl}/keys/${encodeURIComponent(prefix + '*')}`,
          { headers: { Authorization: `Bearer ${upstashToken}` } }
        );
        const data = await res.json();
        const keys = data.result || [];
        if (keys.length) {
          await pipeline(keys.map((k) => ['DEL', k]));
        }
      } catch (err) {
        console.error('Redis clearAll error:', err.message);
      }
    },
  };
}
