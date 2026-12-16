import {
  BufferJSON,
  proto,
  type AuthenticationState,
  type SignalDataTypeMap
} from "@whiskeysockets/baileys";

import { workerApi } from "./worker-api.js";

type AuthRecord = {
  key_type: string;
  key_id: string;
  value: string;
};

type Snapshot = {
  session_id: string;
  creds: string;
  keys: AuthRecord[];
};

type WriteRecord = {
  record_type: "creds" | "key";
  key_type: string;
  key_id: string;
  value: string | null;
};

const BATCH_SIZE = 100;

function serialize(value: unknown): string {
  return JSON.stringify(value, BufferJSON.replacer);
}

function deserialize<T>(value: string): T {
  return JSON.parse(value, BufferJSON.reviver) as T;
}

async function saveInBatches(records: WriteRecord[]): Promise<void> {
  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = records.slice(i, i + BATCH_SIZE);

    await workerApi("auth_write", {
      records: batch
    });
  }
}

export async function createAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  const snapshot = await workerApi<Snapshot>("auth_snapshot");

  if (!snapshot.session_id || !snapshot.creds) {
    throw new Error("WhatsApp session is not initialized");
  }

  const creds = deserialize<AuthenticationState["creds"]>(
    snapshot.creds
  );

  const keyMap = new Map<string, string>();

  for (const row of snapshot.keys ?? []) {
    keyMap.set(`${row.key_type}:${row.key_id}`, row.value);
  }

  const keys: AuthenticationState["keys"] = {
    get: async <T extends keyof SignalDataTypeMap>(
      type: T,
      ids: string[]
    ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};

      for (const id of ids) {
        const raw = keyMap.get(`${String(type)}:${id}`);

        if (!raw) continue;

        let value = deserialize<unknown>(raw);

        if (type === "app-state-sync-key" && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(
            value as object
          );
        }

        result[id] = value as SignalDataTypeMap[T];
      }

      return result;
    },

    set: async (data) => {
      const records: WriteRecord[] = [];

      for (const [type, entries] of Object.entries(data)) {
        if (!entries) continue;

        for (const [keyId, value] of Object.entries(entries)) {
          const mapKey = `${type}:${keyId}`;

          if (value === null || value === undefined) {
            keyMap.delete(mapKey);

            records.push({
              record_type: "key",
              key_type: type,
              key_id: keyId,
              value: null
            });

            continue;
          }

          const serialized = serialize(value);

          keyMap.set(mapKey, serialized);

          records.push({
            record_type: "key",
            key_type: type,
            key_id: keyId,
            value: serialized
          });
        }
      }

      if (records.length > 0) {
        await saveInBatches(records);
      }
    },

    listIds: async function* <T extends keyof SignalDataTypeMap>(
      type: T
    ): AsyncGenerator<string> {
      const prefix = `${String(type)}:`;

      for (const key of keyMap.keys()) {
        if (key.startsWith(prefix)) {
          yield key.slice(prefix.length);
        }
      }
    }
  };

  const state: AuthenticationState = {
    creds,
    keys
  };

  const saveCreds = async (): Promise<void> => {
    await workerApi("auth_write", {
      records: [
        {
          record_type: "creds",
          key_type: "creds",
          key_id: "main",
          value: serialize(state.creds)
        }
      ]
    });
  };

  return {
    state,
    saveCreds
  };
}
