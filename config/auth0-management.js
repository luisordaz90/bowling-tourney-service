// config/auth0-management.js
// Auth0 for the player invitation flow (KAN-68): the Management API calls the
// service is granted (read:users, create:users, create:user_tickets; see
// AUTH0_SETUP.md) and the invite email.
// In test env every call is stubbed, so tests never reach Auth0; see
// tests/player-invite.test.js for assertions on them.

const { AppError } = require('../utils/errors');

const connection = () => process.env.AUTH0_DB_CONNECTION || 'Username-Password-Authentication';

// The invite email is Auth0's password reset email, sent through the public
// /dbconnections/change_password endpoint with the client ID of an application that
// has the DB connection enabled. Auth0 answers 200 even for unknown emails, so a
// failure here is a configuration error (client, connection), not a delivery one.
async function postInviteEmail(email) {
  const { AUTH0_DOMAIN: domain, AUTH0_CLIENT_ID: clientId } = process.env;
  if (!domain || !clientId) {
    throw new AppError(500, 'AUTH0_NOT_CONFIGURED', 'AUTH0_DOMAIN and AUTH0_CLIENT_ID must be set to send invites');
  }
  const res = await fetch(`https://${domain}/dbconnections/change_password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, email, connection: connection() }),
  });
  if (!res.ok) {
    throw new AppError(502, 'INVITE_EMAIL_FAILED', 'Auth0 rejected the invite email request',
      { status: res.status, body: (await res.text()).slice(0, 200) });
  }
}

if (process.env.NODE_ENV === 'test') {
  const { randomUUID } = require('crypto');
  // Default test stubs: plausible data so fixtures can create players.
  module.exports = {
    connection,
    postInviteEmail,
    users: { create: async () => ({ data: { user_id: `auth0|test-${randomUUID()}` } }) },
    usersByEmail: { getByEmail: async () => ({ data: [] }) },
    tickets: { changePassword: async () => ({ data: { ticket: `https://auth0.test/lo/reset?ticket=${randomUUID()}` } }) },
    sendInviteEmail: async () => {},
  };
} else {
  const { ManagementClient } = require('auth0');

  const client = new ManagementClient({
    domain: process.env.AUTH0_DOMAIN,
    clientId: process.env.AUTH0_MGMT_CLIENT_ID,
    clientSecret: process.env.AUTH0_MGMT_CLIENT_SECRET,
  });

  module.exports = {
    connection,
    postInviteEmail,
    users: client.users,
    usersByEmail: client.usersByEmail,
    tickets: client.tickets,
    sendInviteEmail: postInviteEmail,
  };
}
