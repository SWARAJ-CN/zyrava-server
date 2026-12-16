import { z } from "zod";

/** Strip the punctuation people type into phone fields. */
export function normalizePhone(value) {
  return value.replace(/[\s()\-.]/g, "");
}

export const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "Email is too long.")
  .email("Enter a valid email address.");

const phoneField = z
  .string()
  .trim()
  .min(8, "Enter a valid phone number.")
  .max(20, "Phone number is too long.")
  .transform(normalizePhone)
  .refine((value) => /^\+?\d{8,15}$/.test(value), {
    message: "Use 8–15 digits, optionally starting with +.",
  });

const passwordField = z
  .string()
  .min(8, "Use at least 8 characters.")
  .max(72, "Use at most 72 characters.")
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, {
    message: "Choose a shorter password. Some characters take more space.",
  })
  .regex(/[A-Za-z]/, "Include at least one letter.")
  .regex(/\d/, "Include at least one number.");

export const nameField = z.string().trim().min(2, "Name is too short.").max(80);

const recoveryToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const recoverySchema = (fields) => z.object({
  body: z.object(fields).strict(),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
}).strict();
export const requestResetSchema = recoverySchema({ email: emailField });
export const verifyResetSchema = recoverySchema({ requestId: recoveryToken, code: z.string().regex(/^\d{6}$/) });
export const completeResetSchema = recoverySchema({
  requestId: recoveryToken, resetToken: recoveryToken, password: passwordField,
});

export const registerSchema = z
  .object({
    body: z
      .object({
        name: nameField.optional(),
        email: emailField.optional(),
        phone: phoneField.optional(),
        password: passwordField,
        remember: z.boolean().optional().default(false),
      })
      .strict()
      .refine((body) => Boolean(body.email || body.phone), {
        message: "Enter an email address or a phone number.",
        path: ["email"],
      }),
    query: z.object({}).strict(),
    params: z.object({}).strict(),
  })
  .strict();

export const loginSchema = z
  .object({
    body: z
      .object({
        identifier: z.union([emailField, phoneField]),
        // Keep old passwords usable. The byte limit applies when creating a hash.
        password: z
          .string()
          .min(1, "Enter your password.")
          .max(72, "Use at most 72 characters."),
        remember: z.boolean().optional().default(false),
      })
      .strict(),
    query: z.object({}).strict(),
    params: z.object({}).strict(),
  })
  .strict();

export const adminLoginSchema = z.object({
  body: z.object({
    email: emailField,
    password: z.string().min(1).max(1024),
  }).strict(),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
}).strict();

export const socialLoginSchema = z.object({
  body: z.object({
    idToken: z.string().min(1).max(12000),
    remember: z.boolean().optional().default(false),
    currentPassword: z.string().min(1).max(72).optional(),
  }).strict(),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
}).strict();
