"use node";

import { ConvexError, v } from "convex/values";
import { action } from "../_generated/server";
import { internal } from "../_generated/api";
import { createHash, randomInt, randomUUID } from "crypto";
import { OTP_ATTEMPTS, OTP_SIZE } from "../CONSTANTS";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generateOtp(): string {
  const min = Math.pow(10, OTP_SIZE - 1);
  const max = Math.pow(10, OTP_SIZE);
  return randomInt(min, max).toString();
}

export const sendOtpAdmin = action({
  args: {
    phoneNumber: v.string(),
  },
  handler: async (ctx, { phoneNumber }) => {
    const ph = phoneNumber.startsWith("+91")
      ? phoneNumber.slice(3)
      : phoneNumber;

    const user: any = await ctx.runQuery(internal.routes.auth.getUserByPhone, {
      phoneNumber: ph,
    });

    if (
      !user ||
      !user.userPermissions.some((userPermission: any) =>
        ["Admin", "Super Admin"].includes(userPermission.permission),
      )
    ) {
      throw new ConvexError("Invalid credentials.");
    }

    const otp = generateOtp();
    console.log("OTP sent to admin: ", otp)

    const hashedOtp = sha256(otp);
    const smsLicense = process.env.SMS_LICENSE;
    const smsUrl = process.env.SMS_URL;
    if (smsLicense === undefined || smsUrl === undefined)
      throw new ConvexError("Failed to send OTP.");

    await ctx.runMutation(internal.routes.auth.upsertOtpSession, {
      phoneNumber,
      hashedOtp,
    });

    const smsData = {
      phone_number: `+91${ph}`,
      message_type: "registration_otp",
      otp,
    };

    const smsHeaders = {
      accept: "application/json",
      "auth-client": "LSCL",
      "auth-licence": smsLicense,
      "Content-Type": "application/json",
    };

    // const response = await fetch(smsUrl, {
    //   method: "POST",
    //   headers: smsHeaders,
    //   body: JSON.stringify(smsData),
    // });

    // if (!response.ok) {
    //   const errorText = await response.text().catch(() => "Unknown error");
    //   throw new ConvexError(
    //     `SMS gateway error ${response.status}: ${errorText}`,
    //   );
    // }

    return { success: true };
  },
});

export const sendOtp = action({
  args: {
    phoneNumber: v.string(),
  },
  handler: async (ctx, { phoneNumber }) => {
    // Fixed OTP for the Google Play review numbers in both mobile apps.
    if (
      phoneNumber === "7889393235" ||
      phoneNumber === "+917889393235" ||
      phoneNumber === "9149751821" ||
      phoneNumber === "+919149751821"
    ) {
      await ctx.runMutation(internal.routes.auth.upsertOtpSession, {
        phoneNumber,
        hashedOtp: sha256("000000"),
      });
      return { success: true };
    }

    const otp = generateOtp();

    const hashedOtp = sha256(otp);
    const smsLicense = process.env.SMS_LICENSE;
    const smsUrl = process.env.SMS_URL;
    if (smsLicense === undefined || smsUrl === undefined)
      throw new ConvexError("Failed to send OTP.");

    await ctx.runMutation(internal.routes.auth.upsertOtpSession, {
      phoneNumber,
      hashedOtp,
    });

    const smsData = {
      phone_number: `+91${phoneNumber}`,
      message_type: "registration_otp",
      otp,
    };

    const smsHeaders = {
      accept: "application/json",
      "auth-client": "LSCL",
      "auth-licence": smsLicense,
      "Content-Type": "application/json",
    };

    const response = await fetch(smsUrl, {
      method: "POST",
      headers: smsHeaders,
      body: JSON.stringify(smsData),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      throw new ConvexError(
        `SMS gateway error ${response.status}: ${errorText}`,
      );
    }

    return { success: true };
  },
});

export const verifyOtp = action({
  args: {
    phoneNumber: v.string(),
    otp: v.string(),
  },
  handler: async (ctx, { phoneNumber, otp }) => {
    const candidateHash = sha256(otp);
    const session = await ctx.runQuery(internal.routes.auth.getOtpSession, {
      phoneNumber,
    });

    if (!session) {
      throw new ConvexError("Please request a new OTP.");
    }

    if (Date.now() > session.expiresAt) {
      await ctx.runMutation(internal.routes.auth.deleteOtpSession, {
        phoneNumber,
      });
      throw new ConvexError("OTP has expired. Please request a new one.");
    }

    if (candidateHash !== session.hashedOtp) {
      await ctx.runMutation(internal.routes.auth.incrementAttempts, {
        phoneNumber,
      });

      const attemptsLeft = OTP_ATTEMPTS - (session.attempts + 1);
      if (attemptsLeft <= 0) {
        throw new ConvexError(
          "Too many incorrect attempts. Please request a new OTP.",
        );
      }

      const message = ` ${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} remaining.`;
      throw new ConvexError(`Incorrect OTP.${message}`);
    }

    await ctx.runMutation(internal.routes.auth.deleteOtpSession, {
      phoneNumber,
    });

    const ph = phoneNumber
      ? phoneNumber.startsWith("+91")
        ? phoneNumber.slice(3)
        : phoneNumber
      : "";

    const existingUser: any = await ctx.runQuery(
      internal.routes.auth.getUserByPhone,
      { phoneNumber: ph },
    );

    if (existingUser) {
      const sessionToken = randomUUID();
      await ctx.runMutation(internal.routes.auth.createSession, {
        userId: existingUser._id,
        phoneNumber,
        sessionToken,
      });
      return {
        userExists: true,
        sessionToken,
        userId: existingUser._id as string,
      };
    }

    return {
      userExists: false,
      sessionToken: null,
      userId: null,
    };
  },
});

export const verifyOtpAdmin = action({
  args: {
    phoneNumber: v.string(),
    otp: v.string(),
  },
  handler: async (ctx, { phoneNumber, otp }) => {
    const candidateHash = sha256(otp);
    const session = await ctx.runQuery(internal.routes.auth.getOtpSession, {
      phoneNumber,
    });

    if (!session) {
      throw new ConvexError("Please request a new OTP.");
    }

    if (Date.now() > session.expiresAt) {
      await ctx.runMutation(internal.routes.auth.deleteOtpSession, {
        phoneNumber,
      });
      throw new ConvexError("OTP has expired. Please request a new one.");
    }

    if (candidateHash !== session.hashedOtp) {
      await ctx.runMutation(internal.routes.auth.incrementAttempts, {
        phoneNumber,
      });

      const attemptsLeft = OTP_ATTEMPTS - (session.attempts + 1);
      if (attemptsLeft <= 0) {
        throw new ConvexError(
          "Too many incorrect attempts. Please request a new OTP.",
        );
      }

      const message = ` ${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} remaining.`;
      throw new ConvexError(`Incorrect OTP.${message}`);
    }

    const ph = phoneNumber
      ? phoneNumber.startsWith("+91")
        ? phoneNumber.slice(3)
        : phoneNumber
      : "";

    const user: any = await ctx.runQuery(internal.routes.auth.getUserByPhone, {
      phoneNumber: ph,
    });

    if (!user) throw new ConvexError("User doesn't exist");
    if (
      !user.userPermissions.some(
        (userPermission: any) =>
          ["Admin", "Super Admin"].includes(userPermission.permission),
      )
    )
      throw new ConvexError("Access denied. Invalid credentials.");

    const sessionToken = randomUUID();
    await ctx.runMutation(internal.routes.auth.createSession, {
      userId: user._id,
      phoneNumber,
      sessionToken,
    });
    await ctx.runMutation(internal.routes.auth.deleteOtpSession, {
      phoneNumber,
    });
    return {
      sessionToken,
      userId: user._id as string,
    };
  },
});

export const createSessionForUser = action({
  args: {
    userId: v.id("user"),
    phoneNumber: v.string(),
  },
  handler: async (ctx, { userId, phoneNumber }) => {
    const sessionToken = randomUUID();
    await ctx.runMutation(internal.routes.auth.createSession, {
      userId,
      phoneNumber,
      sessionToken,
    });
    return { sessionToken };
  },
});
