import { body, param } from "express-validator";

export const createOrderValidators = [
	body("id")
		.custom((value, { req }) => req.user?.role === "merchant" || Boolean(value))
		.withMessage("id is required"),
	body("m")
		.custom((value, { req }) => req.user?.role === "merchant" || Boolean(value))
		.withMessage("merchant is required"),
	body("c.f").notEmpty().withMessage("customer first name is required"),
	// Phone may be omitted when it is typed inside the address (extracted server-side).
	body("c.p")
		.custom((value, { req }) => {
			if (typeof value === "string" && value.trim() !== "") return true;
			const a = req.body?.c?.loc?.a;
			return typeof a === "string" && a.trim() !== "";
		})
		.withMessage("customer phone is required"),
	body("c.loc.d").optional({ values: "falsy" }).isString(),
	body("c.loc.cty").optional({ values: "falsy" }).isString(),
	body("c.loc.a")
		.optional({ values: "falsy" })
		.isString()
		.isLength({ max: 500 })
		.withMessage("address must be 500 characters or fewer"),
	body("c")
		.custom((c) => {
			const loc = c?.loc || {};
			const hasAddress = typeof loc.a === "string" && loc.a.trim() !== "";
			return hasAddress || Boolean(loc.d && loc.cty);
		})
		.withMessage("address or location is required"),
	body("pr.t").isNumeric().withMessage("total price must be a number"),
	body("pr.d")
		.optional()
		.isNumeric()
		.withMessage("delivery charge must be a number"),
	body("s")
		.custom((value, { req }) => {
			if (req.user?.role === "merchant" || value == null) return true;
			const numericStatus = Number(value);
			return Number.isInteger(numericStatus) && numericStatus >= 0 && numericStatus <= 6;
		})
		.withMessage("status must be 0-6"),
	body("driver").optional({ nullable: true }).isString(),
	body("e").optional().isBoolean(),
	body("eN").optional().isString(),
	// The merchant's own order number, echoed back in status webhooks.
	body("ref")
		.optional({ values: "null" })
		.custom((value, { req }) => req.user?.role === "merchant")
		.withMessage("ref can only be set by the merchant")
		.bail()
		.isString()
		.trim()
		.isLength({ min: 1, max: 100 })
		.withMessage("ref must be 1-100 characters"),
];

export const updateOrderValidators = [
	param("id").notEmpty().withMessage("order id is required"),
	body("m").optional().isString(),
	body("driver").optional({ nullable: true }).isString(),
	body("c.f").optional().isString(),
	body("c.l").optional().isString(),
	body("c.p").optional().isString(),
	body("c.loc.d").optional().isString(),
	body("c.loc.cty").optional().isString(),
	body("c.loc.a").optional().isString().isLength({ max: 500 }),
	body("pr.t").optional().isNumeric().withMessage("total price must be a number"),
	body("pr.d")
		.optional()
		.isNumeric()
		.withMessage("delivery charge must be a number"),
	body("s").optional().isInt({ min: 0, max: 6 }).withMessage("status must be 0-6"),
	body("e").optional().isBoolean(),
	body("eN").optional().isString(),
];

export const updateOrderStatusValidators = [
	param("id").notEmpty().withMessage("order id is required"),
	body("s").notEmpty().withMessage("status is required"),
];

export const createPaymentValidators = [
	body("merchantUsername")
		.notEmpty()
		.withMessage("merchantUsername is required"),
	body("orderIds")
		.custom((v) => {
			if (!v) return false;
			if (Array.isArray(v) && v.length) return true;
			if (typeof v === "string" && v.trim()) return true;
			return false;
		})
		.withMessage(
			"orderIds must be a non-empty array or comma-separated string",
		),
	body("amount").optional().isNumeric().withMessage("amount must be numeric"),
];

export const createCollectionValidators = [
	body("driverUsername").notEmpty().withMessage("driverUsername is required"),
	body("orderIds")
		.custom((v) => {
			if (!v) return false;
			if (Array.isArray(v) && v.length) return true;
			if (typeof v === "string" && v.trim()) return true;
			return false;
		})
		.withMessage(
			"orderIds must be a non-empty array or comma-separated string",
		),
	body("amount").optional().isNumeric().withMessage("amount must be numeric"),
];

export const addAdminValidators = [
	body("username").notEmpty().withMessage("username is required"),
	body("email")
		.notEmpty()
		.withMessage("email is required")
		.isEmail()
		.withMessage("email must be valid"),
	body("firstName").optional().isString(),
	body("lastName").optional().isString(),
	body("password")
		.notEmpty()
		.withMessage("password is required")
		.isLength({ min: 8 })
		.withMessage("password must be at least 8 characters")
		.matches(/[a-z]/)
		.withMessage("password must contain a lowercase letter")
		.matches(/[A-Z]/)
		.withMessage("password must contain an uppercase letter")
		.matches(/[0-9]/)
		.withMessage("password must contain a number")
		.matches(/[!@#$%^&*]/)
		.withMessage("password must contain a special character (!@#$%^&*)"),
];

export const addDriverValidators = [
	body("username").notEmpty().withMessage("username is required"),
	body("email")
		.notEmpty()
		.withMessage("email is required")
		.isEmail()
		.withMessage("email must be valid"),
	body("password")
		.notEmpty()
		.withMessage("password is required")
		.isLength({ min: 8 })
		.withMessage("password must be at least 8 characters")
		.matches(/[a-z]/)
		.withMessage("password must contain a lowercase letter")
		.matches(/[A-Z]/)
		.withMessage("password must contain an uppercase letter")
		.matches(/[0-9]/)
		.withMessage("password must contain a number")
		.matches(/[!@#$%^&*]/)
		.withMessage("password must contain a special character (!@#$%^&*)"),
	body("firstName").optional().isString(),
	body("lastName").optional().isString(),
];

export const addMerchantValidators = [
	body("username").notEmpty().withMessage("username is required"),
	body("email")
		.notEmpty()
		.withMessage("email is required")
		.isEmail()
		.withMessage("email must be valid"),
	body("password")
		.notEmpty()
		.withMessage("password is required")
		.isLength({ min: 8 })
		.withMessage("password must be at least 8 characters")
		.matches(/[a-z]/)
		.withMessage("password must contain a lowercase letter")
		.matches(/[A-Z]/)
		.withMessage("password must contain an uppercase letter")
		.matches(/[0-9]/)
		.withMessage("password must contain a number")
		.matches(/[!@#$%^&*]/)
		.withMessage("password must contain a special character (!@#$%^&*)"),
	body("accountType").optional().isIn(["prepaid", "postpaid"]),
	body("orderIdPrefix")
		.optional({ checkFalsy: true })
		.isString()
		.isLength({ max: 8 })
		.withMessage("order ID prefix must be 8 characters or fewer")
		.matches(/^[a-zA-Z0-9]*$/)
		.withMessage("order ID prefix can only contain letters and numbers"),
];

export const updateUserValidators = [
	param("id").notEmpty().withMessage("user id is required"),
	body("email")
		.optional({ checkFalsy: true })
		.isEmail()
		.withMessage("email must be valid"),
	body("firstName").optional().isString(),
	body("lastName").optional().isString(),
	body("paymentDay").optional().isString(),
	body("orderIdPrefix")
		.optional({ checkFalsy: true })
		.isString()
		.isLength({ max: 8 })
		.withMessage("order ID prefix must be 8 characters or fewer")
		.matches(/^[a-zA-Z0-9]*$/)
		.withMessage("order ID prefix can only contain letters and numbers"),
	body("password")
		.optional({ checkFalsy: true })
		.isLength({ min: 6 })
		.withMessage("password must be at least 6 characters"),
];

export const loginValidators = [
	body("username").notEmpty().withMessage("username is required"),
	body("password").notEmpty().withMessage("password is required"),
];

const strongPassword = body("newPassword")
	.notEmpty()
	.withMessage("newPassword is required")
	.isLength({ min: 8 })
	.withMessage("password must be at least 8 characters")
	.matches(/[a-z]/)
	.withMessage("password must contain a lowercase letter")
	.matches(/[A-Z]/)
	.withMessage("password must contain an uppercase letter")
	.matches(/[0-9]/)
	.withMessage("password must contain a number")
	.matches(/[!@#$%^&*]/)
	.withMessage("password must contain a special character (!@#$%^&*)");

export const changePasswordValidators = [
	body("currentPassword").notEmpty().withMessage("currentPassword is required"),
	strongPassword,
];

export const forgotPasswordValidators = [
	body("email")
		.notEmpty()
		.withMessage("email is required")
		.isEmail()
		.withMessage("email must be valid"),
];

export const resetPasswordValidators = [
	body("token").notEmpty().withMessage("token is required"),
	strongPassword,
];

export const addLocationValidators = [
	body("district").notEmpty().withMessage("district is required"),
	body("cityEn").notEmpty().withMessage("cityEn is required"),
	body("cityAr").optional().isString(),
];
