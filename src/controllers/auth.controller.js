import crypto from "crypto";
import bcrypt from "bcrypt";
import prisma from "../config/prisma.js";
import { signAuthToken, setAuthCookie } from "../utils/auth-token.js";
import {
	recordFailedAttempt,
	resetAttempts,
	getAttempts,
} from "../utils/loginAttemptTracker.js";
import { sendPasswordResetEmail } from "../services/mailer.service.js";
import { normalizeRoleForOutput } from "../utils/roleMapper.js";
import { serializeUser } from "./user/serializers.js";
import { THEMES } from "../utils/themes.js";

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

async function login(req, res, next) {
	console.log("🔥 LOGIN CONTROLLER REACHED");
	try {
		const { username, password } = req.body;
		if (!username || !password) {
			return res
				.status(400)
				.json({ error: "Username and password are required" });
		}

		// Check if account is locked
		const attempts = getAttempts(username);
		if (attempts.locked) {
			return res.status(429).json({
				error: `Account locked due to too many failed login attempts. Try again in ${attempts.remainingTime} seconds.`,
			});
		}

		const user = await prisma.user.findUnique({ where: { username } });
		if (!user) {
			recordFailedAttempt(username);
			return res
				.status(401)
				.json({ error: "Invalid username or password" });
		}
		const isMatch = await bcrypt.compare(password, user.password);
		if (!isMatch) {
			const isLocked = recordFailedAttempt(username);
			if (isLocked) {
				return res.status(429).json({
					error: "Account locked due to too many failed login attempts. Try again in 15 minutes.",
				});
			}
			return res
				.status(401)
				.json({ error: "Invalid username or password" });
		}
		if (user.blocked) return res.status(403).json({ error: "This account is blocked" });

		// Reset attempts on successful login
		resetAttempts(username);
		const role = normalizeRoleForOutput(user.role);
		const token = signAuthToken({
			id: user.id,
			role,
			username: user.username,
		});
		setAuthCookie(res, token);

		res.json({
			success: true,
			token,
			refreshToken: token,
			role,
			username: user.username,
			user: {
				id: user.id,
				role,
				username: user.username,
				firstName: user.firstName || "",
				lastName: user.lastName || "",
				phone: user.phone || null,
				email: user.email || null,
				accountType: user.accountType || null,
				language: user.language || "en",
			},
		});
	} catch (error) {
		console.error("🔥🔥🔥 LOGIN ERROR 🔥🔥🔥");
		console.error(error);
		console.error("Message:", error?.message);
		console.error("Stack:", error?.stack);

		return res.status(500).json({
			success: false,
			error: error?.message || "Login failed",
		});
	}
}

function createGetMe(db = prisma) {
	return async (req, res, next) => {
		try {
			const user = await db.user.findUnique({
				where: { id: req.user.id },
				select: {
					id: true,
					username: true,
					role: true,
					language: true,
					email: true,
					firstName: true,
					lastName: true,
					phone: true,
					accountType: true,
					paymentDay: true,
					orderIdPrefix: true,
					deliveryFee: true,
					legacyBalance: true,
					deliveryCharges: {
						select: { region: true, price: true },
						orderBy: { region: "asc" },
					},
					createdAt: true,
					updatedAt: true,
				},
			});
			if (!user) return res.status(404).json({ error: "User not found" });
			return res.json(serializeUser(user));
		} catch (error) {
			next(error);
		}
	};
}

const getMe = createGetMe();

async function updateLanguage(req, res, next) {
	try {
		const { language } = req.body || {};
		if (language !== "en" && language !== "ar") {
			return res.status(400).json({ error: "Language must be en or ar" });
		}

		const user = await prisma.user.update({
			where: { id: req.user.id },
			data: { language },
			select: { language: true },
		});

		return res.json({ language: user.language });
	} catch (error) {
		next(error);
	}
}

async function updateTheme(req, res, next) {
	try {
		if (req.user.role !== "admin") {
			return res.status(403).json({ error: "Only admins can change the theme" });
		}
		const { theme } = req.body || {};
		if (!THEMES.includes(theme)) {
			return res.status(400).json({ error: `Theme must be one of: ${THEMES.join(", ")}` });
		}

		const user = await prisma.user.update({
			where: { id: req.user.id },
			data: { theme },
			select: { theme: true },
		});

		return res.json({ theme: user.theme });
	} catch (error) {
		next(error);
	}
}

function logout(req, res) {
	res.clearCookie("token");
	res.redirect("/signin");
}

// Self-service: logged-in user changes their own password
async function changePassword(req, res, next) {
	try {
		const { currentPassword, newPassword } = req.body;
		if (!currentPassword || !newPassword) {
			return res.status(400).json({
				error: "currentPassword and newPassword are required",
			});
		}

		const user = await prisma.user.findUnique({
			where: { id: req.user.id },
		});
		if (!user) return res.status(404).json({ error: "User not found" });

		const isMatch = await bcrypt.compare(currentPassword, user.password);
		if (!isMatch) {
			return res.status(401).json({ error: "Current password is incorrect" });
		}

		await prisma.user.update({
			where: { id: req.user.id },
			data: { password: await bcrypt.hash(newPassword, 10) },
		});

		res.json({ message: "Password changed successfully" });
	} catch (error) {
		next(error);
	}
}

// Public: request a password reset email
function createForgotPassword({
	db = prisma,
	createToken = () => crypto.randomBytes(32).toString("hex"),
	sendEmail = sendPasswordResetEmail,
	now = () => Date.now(),
} = {}) {
	return async function forgotPasswordHandler(req, res, next) {
	try {
		const { email } = req.body;
		if (!email) return res.status(400).json({ error: "email is required" });

		const normalizedEmail = email.toLowerCase();
		const user = await db.user.findUnique({
			where: { email: normalizedEmail },
		});

		// Always respond the same way so we don't leak which emails are registered
		if (user) {
			const rawToken = createToken();
			const hashedToken = crypto
				.createHash("sha256")
				.update(rawToken)
				.digest("hex");

			await db.user.update({
				where: { email: normalizedEmail },
				data: {
					resetPasswordToken: hashedToken,
					resetPasswordExpires: new Date(now() + RESET_TOKEN_TTL_MS),
				},
			});

			const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
			const resetUrl = `${baseUrl}/reset-password?token=${rawToken}`;

			await sendEmail(user.email, resetUrl);
		}

		res.json({
			message:
				"If an account with that email exists, a password reset link has been sent.",
		});
	} catch (error) {
		next(error);
	}
	};
}

const forgotPassword = createForgotPassword();

// Public: complete a password reset using the emailed token
function createResetPassword({
	db = prisma,
	hashPassword = (password) => bcrypt.hash(password, 10),
	now = () => new Date(),
} = {}) {
	return async function resetPasswordHandler(req, res, next) {
	try {
		const { token, newPassword } = req.body;
		if (!token || !newPassword) {
			return res
				.status(400)
				.json({ error: "token and newPassword are required" });
		}

		const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

		const user = await db.user.findFirst({
			where: {
				resetPasswordToken: hashedToken,
				resetPasswordExpires: { gt: now() },
			},
		});

		if (!user) {
			return res.status(400).json({ error: "Invalid or expired reset link" });
		}

		await db.user.update({
			where: { id: user.id },
			data: {
				password: await hashPassword(newPassword),
				resetPasswordToken: null,
				resetPasswordExpires: null,
			},
		});

		res.json({ message: "Password reset successfully" });
	} catch (error) {
		next(error);
	}
	};
}

const resetPassword = createResetPassword();

export {
	login,
	getMe,
	updateLanguage,
	updateTheme,
	logout,
	changePassword,
	forgotPassword,
	resetPassword,
	createGetMe,
	createForgotPassword,
	createResetPassword,
};
