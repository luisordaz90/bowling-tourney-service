// utils/access.js
// Questions about the caller's grants (req.access, see middleware/loadAccessContext).

const isLeagueAdmin = (access, leagueId) => !!leagueId && access.adminOfLeagues.includes(leagueId);

// Admin of at least one league. Used by checks that aren't scoped to a league yet
// (KAN-62 / KAN-67 / KAN-13 scope them to the resource's league).
const isAnyLeagueAdmin = access => access.adminOfLeagues.length > 0;

module.exports = { isLeagueAdmin, isAnyLeagueAdmin };
