import fs from 'node:fs';
import { Api } from 'telegram';
import { createTelegramClient } from './telegram.js';

/** Why automatic group creation is unavailable (null = available). */
export function groupCreatorProblem(tg) {
  if (!tg.botToken) return 'TG_BOT_TOKEN not set';
  if (!tg.apiId || !tg.apiHash) return 'TG_API_ID / TG_API_HASH not set (system Telegram account)';
  if (!fs.existsSync(tg.sessionFile)) return 'system Telegram account not logged in (npm run tg:login)';
  return null;
}

/**
 * Bots cannot create Telegram groups, so a dedicated "system" Telegram user account does it: one private
 * supergroup per ABA account, the platform bot added as admin, and an invite link for the merchant.
 */
export class TelegramGroupCreator {
  #client = null;
  #connecting = null;

  constructor({ config, logger, clientFactory = createTelegramClient }) {
    this.tg = config.tg;
    this.log = logger.child({ mod: 'tg-system' });
    this.clientFactory = clientFactory;
  }

  async #connect() {
    if (this.#client?.connected) return this.#client;
    this.#connecting ??= (async () => {
      const client = this.clientFactory(this.tg, fs.readFileSync(this.tg.sessionFile, 'utf8').trim());
      await client.connect();
      if (!(await client.checkAuthorization())) throw new Error('system Telegram account is not logged in (npm run tg:login)');
      this.#client = client;
      return client;
    })().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async createGroup({ title, about, botUsername }) {
    if (!botUsername) throw new Error('platform bot is not connected yet');
    const client = await this.#connect();
    const created = await client.invoke(new Api.channels.CreateChannel({
      title: String(title).slice(0, 128), about: String(about ?? '').slice(0, 255), megagroup: true,
    }));
    const channel = created.chats?.find((c) => c.className === 'Channel');
    if (!channel) throw new Error('Telegram did not return the new group');
    const bot = await client.getInputEntity(`@${String(botUsername).replace(/^@/, '')}`);
    await client.invoke(new Api.channels.InviteToChannel({ channel, users: [bot] }));
    await client.invoke(new Api.channels.EditAdmin({
      channel,
      userId: bot,
      rank: 'payments',
      adminRights: new Api.ChatAdminRights({ inviteUsers: true, pinMessages: true, other: true }),
    }));
    const invite = await client.invoke(new Api.messages.ExportChatInvite({ peer: channel, title: 'merchant' }));
    const chatId = `-100${channel.id.toString()}`;
    this.log.info({ chatId, title: channel.title }, 'group created');
    return { chatId, title: channel.title, inviteLink: invite.link };
  }

  async stop() {
    await this.#client?.destroy().catch(() => {});
  }
}
