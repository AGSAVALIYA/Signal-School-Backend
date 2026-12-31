// A login name: letters without accents, digits, dot, underscore and hyphen, 3 to 40 in all and at least one letter (only digits
// would be somebody's phone number). The table has the same rule.
const USERNAME = /^(?=.*[a-z])[a-z0-9._-]{3,40}$/;

module.exports = { USERNAME };
