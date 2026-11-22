// The username and password rules, shared with the site (site/js/rules.js), as server errors.
import { passwordProblem, USERNAME_RE, MAX_PASSWORD, isReservedUsername, nameSkeleton } from '../../site/js/rules.js';

export { USERNAME_RE, MAX_PASSWORD, isReservedUsername, nameSkeleton };

// -> { error, status } if the password isn't allowed, else null.
export function checkPassword(password, username) {
  const problem = passwordProblem(password, username);
  return problem ? { error: problem, status: 400 } : null;
}
