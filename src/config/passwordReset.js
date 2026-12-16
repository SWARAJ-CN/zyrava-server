// Express throttles both known and unknown addresses. MongoDB enforces the
// same send budget for real accounts across process restarts and replicas.
export const resetPolicy = Object.freeze({
  codeMinutes: 10,
  grantMinutes: 5,
  maxAttempts: 5,
  resendSeconds: 60,
  emailsPerHour: 5,
  historyDays: 30,
});
