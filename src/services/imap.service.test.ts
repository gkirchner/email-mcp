import type { IConnectionManager } from '../connections/types.js';
import ImapService from './imap.service.js';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function createMockImapClient() {
  const releaseFn = vi.fn();
  return {
    usable: true,
    getMailboxLock: vi.fn().mockResolvedValue({ release: releaseFn }),
    list: vi.fn().mockResolvedValue([]),
    status: vi.fn().mockResolvedValue({ messages: 5, unseen: 2 }),
    fetch: vi.fn().mockReturnValue((async function* fetchMock() {})()),
    search: vi.fn().mockResolvedValue([]),
    messageMove: vi.fn().mockResolvedValue(true),
    messageDelete: vi.fn().mockResolvedValue(true),
    messageFlagsAdd: vi.fn().mockResolvedValue(true),
    messageFlagsRemove: vi.fn().mockResolvedValue(true),
    _releaseFn: releaseFn,
  };
}

function createMockConnectionManager(mockClient: ReturnType<typeof createMockImapClient>) {
  return {
    getAccount: vi.fn().mockReturnValue({
      name: 'test',
      email: 'test@example.com',
      username: 'test@example.com',
      imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
      smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
    }),
    getAccountNames: vi.fn().mockReturnValue(['test']),
    getImapClient: vi.fn().mockResolvedValue(mockClient),
    getSmtpTransport: vi.fn(),
    closeAll: vi.fn(),
  } satisfies IConnectionManager;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  // -----------------------------------------------------------------------
  // listMailboxes
  // -----------------------------------------------------------------------

  describe('listMailboxes', () => {
    it('returns mailbox list with message counts', async () => {
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' },
        { name: 'Sent', path: 'Sent', specialUse: '\\Sent' },
      ]);
      client.status.mockResolvedValue({ messages: 10, unseen: 3 });

      const result = await service.listMailboxes('test');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        name: 'INBOX',
        path: 'INBOX',
        specialUse: '\\Inbox',
        totalMessages: 10,
        unseenMessages: 3,
      });
      expect(result[1]).toEqual({
        name: 'Sent',
        path: 'Sent',
        specialUse: '\\Sent',
        totalMessages: 10,
        unseenMessages: 3,
      });
      expect(client.status).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // moveEmail
  // -----------------------------------------------------------------------

  describe('moveEmail', () => {
    it('moves email between mailboxes', async () => {
      // assertRealMailbox calls client.list() internally
      client.list.mockResolvedValue([{ name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' }]);

      await service.moveEmail('test', '42', 'INBOX', 'Archive');

      expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX');
      expect(client.messageMove).toHaveBeenCalledWith('42', 'Archive', { uid: true });
      expect(client._releaseFn).toHaveBeenCalled();
    });

    it('calls sanitizeMailboxName on inputs', async () => {
      client.list.mockResolvedValue([]);

      // Passing valid names — sanitize should pass them through without error
      await service.moveEmail('test', '1', 'INBOX', 'Sent');

      expect(client.messageMove).toHaveBeenCalledWith('1', 'Sent', { uid: true });
    });
  });

  // -----------------------------------------------------------------------
  // deleteEmail
  // -----------------------------------------------------------------------

  describe('deleteEmail', () => {
    it('permanently deletes when permanent=true', async () => {
      await service.deleteEmail('test', '99', 'INBOX', true);

      expect(client.messageDelete).toHaveBeenCalledWith('99', { uid: true });
      expect(client.messageMove).not.toHaveBeenCalled();
      expect(client._releaseFn).toHaveBeenCalled();
    });

    it('moves to trash when permanent=false', async () => {
      // assertRealMailbox + trash detection both call client.list()
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' },
        { name: 'Trash', path: 'Trash', specialUse: '\\Trash' },
      ]);

      await service.deleteEmail('test', '99', 'INBOX', false);

      expect(client.messageDelete).not.toHaveBeenCalled();
      expect(client.messageMove).toHaveBeenCalledWith('99', 'Trash', { uid: true });
      expect(client._releaseFn).toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // setFlags
  // -----------------------------------------------------------------------

  describe('setFlags', () => {
    it('adds Seen flag for read action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'read');

      expect(client.messageFlagsAdd).toHaveBeenCalledWith('10', ['\\Seen'], { uid: true });
      expect(client.messageFlagsRemove).not.toHaveBeenCalled();
    });

    it('removes Seen flag for unread action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'unread');

      expect(client.messageFlagsRemove).toHaveBeenCalledWith('10', ['\\Seen'], { uid: true });
      expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    });

    it('adds Flagged flag for flag action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'flag');

      expect(client.messageFlagsAdd).toHaveBeenCalledWith('10', ['\\Flagged'], { uid: true });
    });
  });
});

// ---------------------------------------------------------------------------
// Calendar part decoding
// ---------------------------------------------------------------------------

describe('decodeBodyPart', () => {
  const ics =
    'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Möbel Käse\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

  it('decodes base64 with line breaks', async () => {
    const { decodeBodyPart } = await import('./imap.service.js');
    const b64 = Buffer.from(ics, 'utf-8')
      .toString('base64')
      .replace(/(.{20})/g, '$1\r\n');
    expect(decodeBodyPart(Buffer.from(b64), 'base64', 'utf-8')).toBe(ics);
  });

  it('decodes quoted-printable', async () => {
    const { decodeBodyPart } = await import('./imap.service.js');
    const qp = 'SUMMARY:M=C3=B6bel =\r\nKaese';
    expect(decodeBodyPart(Buffer.from(qp), 'quoted-printable', 'utf-8')).toBe(
      'SUMMARY:Möbel Kaese',
    );
  });

  it('passes 7bit/8bit through and respects charset', async () => {
    const { decodeBodyPart } = await import('./imap.service.js');
    expect(decodeBodyPart(Buffer.from(ics), '7bit', 'utf-8')).toBe(ics);
    expect(decodeBodyPart(Buffer.from([0x4d, 0xf6]), '8bit', 'iso-8859-1')).toBe('Mö');
  });
});

describe('getCalendarParts', () => {
  it('finds base64 octet-stream .ics attachments and decodes them', async () => {
    const ics = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n';
    const client = createMockImapClient();
    const fetchOne = vi
      .fn()
      .mockImplementation(async (_id: string, query: Record<string, unknown>) => {
        if (query.bodyStructure) {
          return {
            bodyStructure: {
              type: 'multipart/mixed',
              childNodes: [
                { part: '1', type: 'text/plain' },
                {
                  part: '2',
                  type: 'application/octet-stream',
                  encoding: 'base64',
                  parameters: { name: 'invite.ics' },
                },
              ],
            },
          };
        }
        return { bodyParts: new Map([['2', Buffer.from(Buffer.from(ics).toString('base64'))]]) };
      });
    Object.assign(client, { fetchOne });
    const connections = {
      getImapClient: vi.fn().mockResolvedValue(client),
    } as unknown as IConnectionManager;
    const svc = new ImapService(connections);
    expect(await svc.getCalendarParts('a', 'INBOX', '1')).toEqual([ics]);
    // regression: never use the streaming fetch (nested fetch deadlocks imapflow)
    expect(client.fetch).not.toHaveBeenCalled();
  });
});

describe('getThread', () => {
  it('does not run IMAP commands while the fetch stream is still open', async () => {
    const ctx = createMockImapClient();
    let fetchOpen = false;
    let downloadDuringFetch = false;
    const source = Buffer.from('Subject: x\r\nMessage-ID: <a@b>\r\n\r\nhello');
    async function* stream() {
      fetchOpen = true;
      try {
        yield { uid: 7, envelope: { subject: 'x', messageId: '<a@b>' }, flags: [], source };
        yield { uid: 8, envelope: { subject: 'y', messageId: '<c@d>' }, flags: [], source };
      } finally {
        fetchOpen = false;
      }
    }
    Object.assign(ctx, {
      search: vi.fn().mockResolvedValue([7, 8]),
      fetchOne: vi.fn().mockResolvedValue({ uid: 7, envelope: {}, source }),
      fetch: vi.fn().mockImplementation(() => stream()),
      download: vi.fn().mockImplementation(async () => {
        if (fetchOpen) downloadDuringFetch = true;
        return null;
      }),
    });
    const svc = new ImapService({
      getImapClient: vi.fn().mockResolvedValue(ctx),
    } as unknown as IConnectionManager);
    const result = await svc.getThread('a', '<a@b>');
    expect(result.messageCount).toBe(2);
    expect(downloadDuringFetch).toBe(false);
  });
});
