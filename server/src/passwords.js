// The username, password and email rules, shared with the site (site/js/rules.js), as server errors.
import { passwordProblem, USERNAME_RE, MAX_PASSWORD, isReservedUsername, emailProblem, normalizeEmail, CREATOR } from '../../site/js/rules.js';

export { USERNAME_RE, MAX_PASSWORD, isReservedUsername, normalizeEmail, CREATOR };

// -> { error, status } if this isn't a usable email address, else null.
export function checkEmail(email) {
  const problem = emailProblem(email);
  return problem ? { error: problem, status: 400 } : null;
}

// -> { error, status } if the password isn't allowed, else null.
export function checkPassword(password, username) {
  const problem = passwordProblem(password, username);
  return problem ? { error: problem, status: 400 } : null;
}
