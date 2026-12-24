// Where the instance sends this device's notifications. The Go side
// is internal/push. Queries, never commands: a late one replayed from the outbox would undo a newer one,
// and the page registers on every connection anyway.
import { AppService } from '../protogen/shit/app/v1/api_pb';
import { declared, type Client } from './client';

export const RegisterPush = declared(AppService.method.registerPush);
export const UnregisterPush = declared(AppService.method.unregisterPush);

// Registers the browser's push subscription as this device's, replacing the one before it.
export async function registerPush(client: Client, subscription: PushSubscription): Promise<void> {
  const key = (name: PushEncryptionKeyName) => {
    const k = subscription.getKey(name);
    if (!k) throw new Error(`the push subscription has no ${name} key`);
    return new Uint8Array(k);
  };
  await client.request(RegisterPush, { endpoint: subscription.endpoint, p256dh: key('p256dh'), auth: key('auth') });
}

// Removes this device's push subscription.
export async function unregisterPush(client: Client): Promise<void> {
  await client.request(UnregisterPush, {});
}
