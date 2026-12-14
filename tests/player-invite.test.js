// tests/player-invite.test.js
// Player invitation flow against a mocked Auth0 (KAN-68): the invite email fails
// loudly, creating is idempotent against an Auth0 user left behind, and an invited
// player can get a password-setup link instead of the email.
const request = require('supertest');
const { randomUUID } = require('crypto');
const { query } = require('../config/database');

// Override the auth0-management stubs before loading the app
const management = require('../config/auth0-management');
const mockUsersCreate = vi.fn();
const mockGetByEmail = vi.fn();
const mockSendInviteEmail = vi.fn();
const mockChangePasswordTicket = vi.fn();
management.users.create = mockUsersCreate;
management.usersByEmail.getByEmail = mockGetByEmail;
management.sendInviteEmail = mockSendInviteEmail;
management.tickets.changePassword = mockChangePasswordTicket;

const app = require('../server');

const admin = { 'X-User-Role': 'superadmin' };
const email = prefix => `${prefix}-${randomUUID().slice(0, 8)}@example.com`;
const invite = body => request(app).post('/api/players').set(admin).send(body);
const auth0User = (playerId, connection = 'Username-Password-Authentication') => ({
  user_id: `auth0|existing-${randomUUID()}`,
  identities: [{ connection }],
  app_metadata: playerId ? { player_id: playerId } : {},
});

beforeEach(() => {
  mockUsersCreate.mockReset();
  mockGetByEmail.mockReset();
  mockSendInviteEmail.mockReset();
  mockChangePasswordTicket.mockReset();

  let callCount = 0;
  mockUsersCreate.mockImplementation(() => {
    callCount++;
    return Promise.resolve({ data: { user_id: `auth0|test-user-${Date.now()}-${callCount}` } });
  });
  mockGetByEmail.mockResolvedValue({ data: [] });
  mockSendInviteEmail.mockResolvedValue();
  mockChangePasswordTicket.mockResolvedValue({ data: { ticket: 'https://tenant.auth0.com/lo/reset?ticket=abc' } });
});

describe('POST /api/players (invite flow)', () => {
  it('rejects regular player from creating a player', async () => {
    const res = await request(app)
      .post('/api/players')
      .set('X-User-Role', 'player')
      .send({ name: 'New Player', email: 'new@example.com' });
    expect(res.status).toBe(403);
  });

  it('allows superadmin to create a player with Auth0 invitation', async () => {
    const res = await invite({ name: 'Invited Player', email: 'invited@example.com' });

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('status', 'invited');
    expect(res.body).toHaveProperty('auth0UserId');
    expect(res.body.auth0UserId).toMatch(/^auth0\|test-user-/);
    expect(mockUsersCreate).toHaveBeenCalledTimes(1);
    expect(mockSendInviteEmail).toHaveBeenCalledWith('invited@example.com');

    // Verify Auth0 create call includes player_id in app_metadata
    const createCall = mockUsersCreate.mock.calls[0][0];
    expect(createCall).toHaveProperty('email', 'invited@example.com');
    expect(createCall).toHaveProperty('name', 'Invited Player');
    expect(createCall.app_metadata).toHaveProperty('player_id', res.body.id);
    expect(createCall.email_verified).toBe(true);
    expect(createCall.verify_email).toBe(false);
  });

  it('requires name and email', async () => {
    const res = await invite({ name: 'No Email' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
  });

  it('returns 500 if Auth0 user creation fails', async () => {
    mockUsersCreate.mockRejectedValue(new Error('Auth0 error'));
    const res = await invite({ name: 'Fail Player', email: 'fail@example.com' });
    expect(res.status).toBe(500);
  });

  it('stores player with invited status in DB', async () => {
    const res = await invite({ name: 'DB Check Player', email: 'dbcheck@example.com' });

    expect(res.status).toBe(201);
    const dbResult = await query('SELECT status, auth0_user_id FROM players WHERE id = $1', [res.body.id]);
    expect(dbResult.rows[0].status).toBe('invited');
    expect(dbResult.rows[0].auth0_user_id).toMatch(/^auth0\|test-user-/);
  });

  it('fails the request and stores no player when the invite email is rejected', async () => {
    const { AppError } = require('../utils/errors');
    mockSendInviteEmail.mockRejectedValue(new AppError(502, 'INVITE_EMAIL_FAILED', 'Auth0 rejected the invite email request'));
    const address = email('rejected');

    const res = await invite({ name: 'Rejected Invite', email: address });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('INVITE_EMAIL_FAILED');
    expect((await query('SELECT 1 FROM players WHERE email = $1', [address])).rows).toEqual([]);
  });

  it('a retry reuses the Auth0 user left behind, with the same player_id', async () => {
    const playerId = randomUUID();
    const leftBehind = auth0User(playerId);
    mockGetByEmail.mockResolvedValue({ data: [leftBehind] });

    const res = await invite({ name: 'Retried Invite', email: email('retry') });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: playerId, auth0UserId: leftBehind.user_id, status: 'invited' });
    expect(mockUsersCreate).not.toHaveBeenCalled();
    expect(mockSendInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('ignores Auth0 users of other connections (e.g. Google)', async () => {
    mockGetByEmail.mockResolvedValue({ data: [auth0User(randomUUID(), 'google-oauth2')] });
    const res = await invite({ name: 'Social Twin', email: email('social') });
    expect(res.status).toBe(201);
    expect(mockUsersCreate).toHaveBeenCalledTimes(1);
  });

  it('409 when the player already exists, by email or by the Auth0 user\'s player_id', async () => {
    const created = await invite({ name: 'Existing', email: email('existing') });

    const sameEmail = await invite({ name: 'Existing Again', email: created.body.email });
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.code).toBe('EMAIL_TAKEN');

    mockGetByEmail.mockResolvedValue({ data: [auth0User(created.body.id)] });
    const samePlayer = await invite({ name: 'Existing Elsewhere', email: email('changed') });
    expect(samePlayer.status).toBe(409);
    expect(samePlayer.body.code).toBe('PLAYER_EXISTS');
    expect(mockUsersCreate).toHaveBeenCalledTimes(1);
  });

  it('409 when someone signed up with the email on their own', async () => {
    mockGetByEmail.mockResolvedValue({ data: [auth0User(null)] });
    const res = await invite({ name: 'Self Signed Up', email: email('self') });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('AUTH0_USER_EXISTS');
    expect(mockUsersCreate).not.toHaveBeenCalled();
    expect(mockSendInviteEmail).not.toHaveBeenCalled();
  });
});

describe('The invite email request', () => {
  const realFetch = global.fetch;
  const env = { ...process.env };
  afterEach(() => {
    global.fetch = realFetch;
    for (const key of ['AUTH0_DOMAIN', 'AUTH0_CLIENT_ID']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });

  it('fails loudly without a client ID instead of sending client_id: undefined', async () => {
    process.env.AUTH0_DOMAIN = 'tenant.auth0.com';
    delete process.env.AUTH0_CLIENT_ID;
    global.fetch = vi.fn();
    await expect(management.postInviteEmail('x@example.com')).rejects.toMatchObject({ status: 500, code: 'AUTH0_NOT_CONFIGURED' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('checks Auth0\'s response', async () => {
    process.env.AUTH0_DOMAIN = 'tenant.auth0.com';
    process.env.AUTH0_CLIENT_ID = 'client-123';
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => 'connection not enabled' });

    await expect(management.postInviteEmail('x@example.com')).rejects.toMatchObject({ status: 502, code: 'INVITE_EMAIL_FAILED' });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://tenant.auth0.com/dbconnections/change_password');
    expect(JSON.parse(init.body)).toEqual({
      client_id: 'client-123', email: 'x@example.com', connection: 'Username-Password-Authentication',
    });

    global.fetch = vi.fn().mockResolvedValue({ ok: true, text: async () => 'We just sent you an email' });
    await expect(management.postInviteEmail('x@example.com')).resolves.toBeUndefined();
  });
});

describe('POST /api/players/:id/invite-link', () => {
  it('returns a password-setup link for an invited player, for the same Auth0 user', async () => {
    const created = await invite({ name: 'Link Player', email: email('link') });
    const res = await request(app).post(`/api/players/${created.body.id}/invite-link`).set(admin);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ url: 'https://tenant.auth0.com/lo/reset?ticket=abc', expiresAt: expect.stringMatching(/Z$/) });
    expect(mockChangePasswordTicket).toHaveBeenCalledWith(expect.objectContaining({
      user_id: created.body.auth0UserId, ttl_sec: 86400,
    }));
    expect(mockSendInviteEmail).toHaveBeenCalledTimes(1); // only the original invite
  });

  it('409 once the player is active', async () => {
    const created = await invite({ name: 'Active Player', email: email('active') });
    await query("UPDATE players SET status = 'active' WHERE id = $1", [created.body.id]);
    const res = await request(app).post(`/api/players/${created.body.id}/invite-link`).set(admin);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PLAYER_NOT_INVITED');
  });

  it('403 without player:create, 404 for an unknown player, 502 when Auth0 refuses', async () => {
    const created = await invite({ name: 'Guarded Player', email: email('guarded') });
    const asPlayer = await request(app).post(`/api/players/${created.body.id}/invite-link`).set('X-User-Role', 'player');
    expect(asPlayer.status).toBe(403);

    expect((await request(app).post(`/api/players/${randomUUID()}/invite-link`).set(admin)).status).toBe(404);

    mockChangePasswordTicket.mockRejectedValue(new Error('Insufficient scope'));
    const refused = await request(app).post(`/api/players/${created.body.id}/invite-link`).set(admin);
    expect(refused.status).toBe(502);
    expect(refused.body.code).toBe('INVITE_LINK_FAILED');
  });
});
