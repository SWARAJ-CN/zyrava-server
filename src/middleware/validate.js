const fieldHints = new Map([
  ["body.name", "Check your name."],
  ["body.email", "Enter a valid email address."],
  ["body.phone", "Enter a valid phone number."],
  ["body.identifier", "Enter your email address or phone number."],
  ["body.password", "Check your password and try again."],
  ["body.currentPassword", "Enter your current password."],
]);

/**
 * Validates body + query + params together against a strict Zod schema.
 * Nothing from `req.body` reaches a handler unparsed.
 */
export function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse({
      body: req.body,
      query: req.query,
      params: req.params,
    });

    if (!result.success) {
      const details = result.error.issues.slice(0, 6).flatMap((issue) => {
        const path = issue.path.join(".");
        const message = fieldHints.get(path);
        return message ? [{ path, message }] : [];
      });
      return res.status(422).json({
        error: details.length ? "Please check the highlighted fields." : "Check your entries and try again.",
        details,
      });
    }

    req.valid = result.data;
    return next();
  };
}
