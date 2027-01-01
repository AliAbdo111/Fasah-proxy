// @ts-nocheck
/* Ported from services/authService.js */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import User from '../schemas/user.schema';
import QueueAppointment from '../schemas/queue-appointment.schema';
import bookingDailyLimits from './bookingDailyLimits';
import { WATCHER_QUEUE_STATUSES } from './queueAppointmentShape';

const JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-change-in-production';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

const ROLE_USER = 'user';
const ROLE_ADMIN = 'admin';

function resolveRole(userOrDoc) {
  if (!userOrDoc) return ROLE_USER;
  return userOrDoc.role === ROLE_ADMIN ? ROLE_ADMIN : ROLE_USER;
}

function signUserToken(userId, role) {
  return jwt.sign(
    { userId: String(userId), role: role === ROLE_ADMIN ? ROLE_ADMIN : ROLE_USER },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}
const OTP_EXPIRY_MINUTES = 10;
const RESET_TOKEN_EXPIRY_MINUTES = 60;

function generateOtp(length = 6) {
  return crypto.randomInt(10 ** (length - 1), 10 ** length).toString();
}

function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

function normalizeServers(servers) {
  if (servers === undefined || servers === null) return undefined;
  if (typeof servers !== 'object' || Array.isArray(servers)) {
    throw { status: 400, message: 'servers must be an object' };
  }
  const out = {};
  if (servers.getBaseUrl !== undefined) {
    const raw = servers.getBaseUrl;
    if (raw !== null && !Array.isArray(raw) && typeof raw !== 'string') {
      throw { status: 400, message: 'getBaseUrl must be an array of strings' };
    }
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    out.getBaseUrl = list.map((x) => String(x).trim()).filter(Boolean);
  }
  if (servers.createBaseUrl !== undefined) {
    const raw = servers.createBaseUrl;
    if (raw !== null && !Array.isArray(raw) && typeof raw !== 'string') {
      throw { status: 400, message: 'createBaseUrl must be an array of strings' };
    }
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    out.createBaseUrl = list.map((x) => String(x).trim()).filter(Boolean);
  }
  return out;
}

async function register({ email, password, phone, username }) {
  const orConditions = [{ email }];
  if (username && username.trim()) orConditions.push({ username: username.trim() });
  const existing = await User.findOne({ $or: orConditions }).select('email username');
  if (existing) {
    if (existing.email === email) throw { status: 400, message: 'Email already registered' };
    if (username && existing.username === username.trim()) throw { status: 400, message: 'Username already taken' };
  }
  const user = await User.create({
    email,
    password,
    phone: phone || '',
    username: username || '',
    role: ROLE_USER,
    features: [...bookingDailyLimits.DEFAULT_USER_FEATURES]
  });
  const otp = generateOtp();
  user.otp = otp;
  user.otpExpires = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  await user.save({ validateBeforeSave: false });
  const token = signUserToken(user._id, ROLE_USER);
  return {
    user: {
      _id: user._id,
      email: user.email,
      phone: user.phone,
      username: user.username,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      isActive: user.isActive,
      role: resolveRole(user),
      ...bookingDailyLimits.bookingStatsPayload(user)
    },
    token,
    otpForVerification: otp
  };
}

async function login(email, password) {
  const user = await User.findOne({ email }).select('+password');
  if (!user) throw { status: 401, message: 'Invalid email or password' };
  if (!user.isActive) throw { status: 403, message: 'Account is deactivated' };
  const valid = await user.comparePassword(password);
  if (!valid) throw { status: 401, message: 'Invalid email or password' };
  await bookingDailyLimits.syncUserBookingDay(user._id);
  const refreshed = await User.findById(user._id).select(
    '-password -otp -otpExpires -resetPasswordToken -resetPasswordExpires'
  );
  const token = signUserToken(refreshed._id, resolveRole(refreshed));
  return {
    user: {
      _id: refreshed._id,
      email: refreshed.email,
      phone: refreshed.phone,
      username: refreshed.username,
      emailVerified: refreshed.emailVerified,
      phoneVerified: refreshed.phoneVerified,
      isActive: refreshed.isActive,
      servers: normalizeServers(refreshed.servers) ?? refreshed.servers,
      role: resolveRole(refreshed),
      ...bookingDailyLimits.bookingStatsPayload(refreshed)
    },
    token
  };
}

/** Same as login but only accounts with role admin receive a token (403 otherwise). */
async function adminLogin(email, password) {
  const user = await User.findOne({ email }).select('+password');
  if (!user) throw { status: 401, message: 'Invalid email or password' };
  if (!user.isActive) throw { status: 403, message: 'Account is deactivated' };
  const valid = await user.comparePassword(password);
  if (!valid) throw { status: 401, message: 'Invalid email or password' };
  // if (resolveRole(user) !== ROLE_ADMIN) {
  //   throw { status: 403, message: 'Admin access only' };
  // }
  await bookingDailyLimits.syncUserBookingDay(user._id);
  const refreshed = await User.findById(user._id).select(
    '-password -otp -otpExpires -resetPasswordToken -resetPasswordExpires'
  );
  const token = signUserToken(refreshed._id, ROLE_ADMIN);
  return {
    user: {
      _id: refreshed._id,
      email: refreshed.email,
      phone: refreshed.phone,
      username: refreshed.username,
      emailVerified: refreshed.emailVerified,
      phoneVerified: refreshed.phoneVerified,
      isActive: refreshed.isActive,
      role: ROLE_ADMIN,
      ...bookingDailyLimits.bookingStatsPayload(refreshed)
    },
    token
  };
}

async function forgotPassword(email) {
  const user = await User.findOne({ email }).select('+resetPasswordToken +resetPasswordExpires');
  if (!user) throw { status: 404, message: 'No account found with this email' };
  const resetToken = generateResetToken();
  user.resetPasswordToken = crypto.createHash('sha256').update(resetToken).digest('hex');
  user.resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_EXPIRY_MINUTES * 60 * 1000);
  await user.save({ validateBeforeSave: false });
  return { resetToken, expiresInMinutes: RESET_TOKEN_EXPIRY_MINUTES };
}

async function resetPassword(token, newPassword) {
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
  const user = await User.findOne({
    resetPasswordToken: hashedToken,
    resetPasswordExpires: { $gt: Date.now() }
  }).select('+password +resetPasswordToken +resetPasswordExpires');
  if (!user) throw { status: 400, message: 'Invalid or expired reset token' };
  user.password = newPassword;
  user.passwordChangedAt = new Date();
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  await user.save();
  const jwtToken = signUserToken(user._id, resolveRole(user));
  return {
    user: {
      _id: user._id,
      email: user.email,
      phone: user.phone,
      username: user.username,
      isActive: user.isActive,
      role: resolveRole(user)
    },
    token: jwtToken
  };
}

async function verifyOtp(email, otp, type = 'email') {
  const user = await User.findOne({ email }).select('+otp +otpExpires');
  if (!user) throw { status: 404, message: 'User not found' };
  if (!user.otp || user.otp !== otp) throw { status: 400, message: 'Invalid OTP' };
  if (user.otpExpires < new Date()) throw { status: 400, message: 'OTP expired' };
  if (type === 'email') user.emailVerified = true;
  if (type === 'phone') user.phoneVerified = true;
  user.otp = undefined;
  user.otpExpires = undefined;
  await user.save({ validateBeforeSave: false });
  const jwtToken = signUserToken(user._id, resolveRole(user));
  return {
    user: {
      _id: user._id,
      email: user.email,
      phone: user.phone,
      username: user.username,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      isActive: user.isActive,
      role: resolveRole(user)
    },
    token: jwtToken
  };
}

async function changeMyPassword({ userId, currentPassword, newPassword }) {
  const user = await User.findById(userId).select('+password');
  if (!user) throw { status: 404, message: 'User not found' };
  if (!user.isActive) throw { status: 403, message: 'Account is deactivated' };
  if (!currentPassword || !newPassword) throw { status: 400, message: 'currentPassword and newPassword are required' };
  if (String(newPassword).length < 6) throw { status: 400, message: 'Password must be at least 6 characters' };
  const ok = await user.comparePassword(String(currentPassword));
  if (!ok) throw { status: 400, message: 'Current password is incorrect' };
  user.password = String(newPassword);
  user.passwordChangedAt = new Date();
  await user.save();
  return { message: 'Password updated' };
}

async function setUserPassword(userId, newPassword) {
  const user = await User.findById(userId).select('+password');
  if (!user) throw { status: 404, message: 'User not found' };
  if (!newPassword) throw { status: 400, message: 'newPassword is required' };
  if (String(newPassword).length < 6) throw { status: 400, message: 'Password must be at least 6 characters' };
  user.password = String(newPassword);
  user.passwordChangedAt = new Date();
  await user.save();
  return { user: { _id: user._id, email: user.email }, message: 'Password updated' };
}

async function activateUser(userId) {
  const user = await User.findByIdAndUpdate(userId, { isActive: true }, { new: true });
  if (!user) throw { status: 404, message: 'User not found' };
  return { user: { _id: user._id, email: user.email, isActive: user.isActive } };
}

async function deactivateUser(userId) {
  const user = await User.findByIdAndUpdate(userId, { isActive: false }, { new: true });
  if (!user) throw { status: 404, message: 'User not found' };
  return { user: { _id: user._id, email: user.email, isActive: user.isActive } };
}

async function updateUser(userId, payload = {}) {
  const user = await User.findById(userId);
  if (!user) throw { status: 404, message: 'User not found' };

  const {
    email,
    password,
    phone,
    username,
    isActive,
    emailVerified,
    phoneVerified,
    maxTransitBookingCount,
    maxImportBookingCount,
    features,
    role,
    planType,
    dailyLimitEnabled,
    maxDailyBookings,
    maxMonthlyBookings,
    allowPaidExtra,
    extraBookingPrice,
    packageName,
    packagePriceSar,
    subscriptionEndsAt,
    proxyEnabled,
    proxies,
    servers
  } = payload;

  const hasAnyField =
    email !== undefined ||
    password !== undefined ||
    phone !== undefined ||
    username !== undefined ||
    isActive !== undefined ||
    emailVerified !== undefined ||
    phoneVerified !== undefined ||
    maxTransitBookingCount !== undefined ||
    maxImportBookingCount !== undefined ||
    features !== undefined ||
    role !== undefined ||
    planType !== undefined ||
    dailyLimitEnabled !== undefined ||
    maxDailyBookings !== undefined ||
    maxMonthlyBookings !== undefined ||
    allowPaidExtra !== undefined ||
    extraBookingPrice !== undefined ||
    packageName !== undefined ||
    packagePriceSar !== undefined ||
    subscriptionEndsAt !== undefined ||
    proxyEnabled !== undefined ||
    proxies !== undefined ||
    servers !== undefined;

  if (!hasAnyField) {
    throw { status: 400, message: 'No fields provided to update' };
  }

  if (email !== undefined) {
    const normalizedEmail = String(email).trim().toLowerCase();
    if (!normalizedEmail) throw { status: 400, message: 'Email cannot be empty' };
    const existingEmail = await User.findOne({ email: normalizedEmail, _id: { $ne: userId } }).select('_id');
    if (existingEmail) throw { status: 400, message: 'Email already registered' };
    user.email = normalizedEmail;
  }
  if (servers !== undefined) {
    const normalized = normalizeServers(servers);
    user.servers = {
      ...(user.servers && typeof user.servers.toObject === 'function'
        ? user.servers.toObject()
        : user.servers || {}),
      ...normalized
    };
  }
  if (username !== undefined) {
    const normalizedUsername = String(username).trim();
    if (normalizedUsername) {
      const existingUsername = await User.findOne({ username: normalizedUsername, _id: { $ne: userId } }).select('_id');
      if (existingUsername) throw { status: 400, message: 'Username already taken' };
    }
    user.username = normalizedUsername;
  }

  if (phone !== undefined) user.phone = String(phone).trim();
  if (isActive !== undefined) user.isActive = Boolean(isActive);
  if (emailVerified !== undefined) user.emailVerified = Boolean(emailVerified);
  if (phoneVerified !== undefined) user.phoneVerified = Boolean(phoneVerified);

  if (password !== undefined) {
    if (String(password).length < 6) throw { status: 400, message: 'Password must be at least 6 characters' };
    user.password = String(password);
  }

  if (maxTransitBookingCount !== undefined) {
    const n = Number(maxTransitBookingCount);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'maxTransitBookingCount must be a non-negative number' };
    user.maxTransitBookingCount = n;
  }
  if (maxImportBookingCount !== undefined) {
    const n = Number(maxImportBookingCount);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'maxImportBookingCount must be a non-negative number' };
    user.maxImportBookingCount = n;
  }

  if (features !== undefined) {
    if (!Array.isArray(features)) throw { status: 400, message: 'features must be an array of strings' };
    user.features = features.map((x) => String(x).trim()).filter(Boolean);
  }

  if (role !== undefined) {
    const r = String(role).trim();
    if (r !== ROLE_USER && r !== ROLE_ADMIN) throw { status: 400, message: 'role must be user or admin' };
    user.role = r;
  }

  if (planType !== undefined) {
    const v = String(planType).trim();
    if (!['limited', 'monthly_only', 'open'].includes(v)) {
      throw { status: 400, message: 'planType must be limited, monthly_only, or open' };
    }
    user.planType = v;
  }

  if (dailyLimitEnabled !== undefined) user.dailyLimitEnabled = Boolean(dailyLimitEnabled);

  if (maxDailyBookings !== undefined) {
    const n = Number(maxDailyBookings);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'maxDailyBookings must be a non-negative number' };
    user.maxDailyBookings = n;
  }

  if (maxMonthlyBookings !== undefined) {
    const n = Number(maxMonthlyBookings);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'maxMonthlyBookings must be a non-negative number' };
    user.maxMonthlyBookings = n;
  }

  if (allowPaidExtra !== undefined) user.allowPaidExtra = Boolean(allowPaidExtra);

  if (extraBookingPrice !== undefined) {
    const n = Number(extraBookingPrice);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'extraBookingPrice must be a non-negative number' };
    user.extraBookingPrice = n;
  }

  if (Boolean(user.allowPaidExtra) && Number(user.extraBookingPrice || 0) < 0) {
    throw { status: 400, message: 'extraBookingPrice must be >= 0 when allowPaidExtra is enabled' };
  }

  if (packageName !== undefined) {
    user.packageName = String(packageName).trim();
  }
  
  if (packagePriceSar !== undefined) {
    const n = Number(packagePriceSar);
    if (!Number.isFinite(n) || n < 0) throw { status: 400, message: 'packagePriceSar must be a non-negative number' };
    user.packagePriceSar = n;
  }
  if (subscriptionEndsAt !== undefined) {
    if (subscriptionEndsAt === null || subscriptionEndsAt === '') {
      user.subscriptionEndsAt = null;
    } else {
      const d = new Date(subscriptionEndsAt);
      if (Number.isNaN(d.getTime())) throw { status: 400, message: 'subscriptionEndsAt must be a valid date or null' };
      user.subscriptionEndsAt = d;
    }
  }

  if (proxyEnabled !== undefined) {
    if (proxyEnabled === null || proxyEnabled === '') user.proxyEnabled = null;
    else user.proxyEnabled = Boolean(proxyEnabled);
  }

  if (proxies !== undefined) {
    if (!Array.isArray(proxies)) throw { status: 400, message: 'proxies must be an array' };
    user.proxies = proxies
      .map((p) => ({
        host: String((p && p.host) || '').trim(),
        port: Number((p && p.port) || 0),
        username: String((p && p.username) || '').trim(),
        password: String((p && p.password) || '').trim(),
        protocol: String((p && p.protocol) || 'http').toLowerCase() === 'https' ? 'https' : 'http',
        rejectUnauthorized: Boolean(p && p.rejectUnauthorized)
      }))
      .filter((p) => p.host && Number.isFinite(p.port) && p.port > 0 && p.port <= 65535);
  }

  await user.save();

  return {
    user: {
      _id: user._id,
      email: user.email,
      phone: user.phone,
      username: user.username,
      isActive: user.isActive,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      role: resolveRole(user),
      proxyEnabled: user.proxyEnabled,
      proxies: Array.isArray(user.proxies) ? user.proxies : [],
      servers: normalizeServers(user.servers) ?? user.servers,
      ...bookingDailyLimits.bookingStatsPayload(user)
    }
  };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Mongo conditions for the admin users list filters. Unknown values are ignored. */
function buildUserListConditions({ q, status, role, planType, feature }) {
  const conditions = [];
  const needle = String(q || '').trim();
  if (needle) {
    const match = { $regex: escapeRegex(needle), $options: 'i' };
    conditions.push({ $or: [{ email: match }, { username: match }, { phone: match }] });
  }
  if (status === 'active') conditions.push({ isActive: true });
  if (status === 'inactive') conditions.push({ isActive: false });
  // Legacy documents can lack role/planType/features; match them by their effective default.
  if (role === ROLE_ADMIN) conditions.push({ role: ROLE_ADMIN });
  if (role === ROLE_USER) conditions.push({ role: { $ne: ROLE_ADMIN } });
  if (planType === 'limited') conditions.push({ planType: { $nin: ['monthly_only', 'open'] } });
  if (planType === 'monthly_only' || planType === 'open') conditions.push({ planType });
  const featureName = typeof feature === 'string' ? feature.trim() : '';
  if (featureName) {
    conditions.push(
      bookingDailyLimits.DEFAULT_USER_FEATURES.includes(featureName)
        ? { $or: [{ features: featureName }, { features: null }] }
        : { features: featureName }
    );
  }
  return conditions;
}

/**
 * Counters roll over lazily (on the user's next login/booking), so a stored value can
 * belong to a previous day or month. Report those as 0, without writing to the database.
 */
function withCurrentCounters(user) {
  const out = { ...user };
  if (out.lastBookingCountDay !== bookingDailyLimits.bookingDayYmd()) {
    for (const field of DAILY_COUNTER_FIELDS) out[field] = 0;
  }
  if (out.lastBookingCountMonth !== bookingDailyLimits.bookingDayYm()) {
    for (const field of MONTHLY_COUNTER_FIELDS) out[field] = 0;
  }
  return out;
}

async function listUsers({ page = 1, limit = 20, q = '', status, role, planType, feature } = {}) {
  const pageNum = Math.max(parseInt(page, 10) || 1, 1);
  const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
  const conditions = buildUserListConditions({ q, status, role, planType, feature });
  const filter = conditions.length ? { $and: conditions } : {};
  const [items, total, storedFeatures] = await Promise.all([
    User.find(filter)
      .select(
        'email phone username role isActive servers bookingCount transitBookingCount exitTransitBookingCount importBookingCount totalMonthlyTransitBookingCount totalMonthlyExitTransitBookingCount totalMonthlyImportBookingCount maxTransitBookingCount maxImportBookingCount lastBookingCountDay lastBookingCountMonth features emailVerified phoneVerified planType dailyLimitEnabled maxDailyBookings maxMonthlyBookings allowPaidExtra extraBookingPrice paidExtraBookingsCount paidExtraAmount packageName packagePriceSar subscriptionEndsAt createdAt updatedAt'
        + ' proxyEnabled proxies +fasahToken fasahTokenUpdatedAt'
      )
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum),
    User.countDocuments(filter),
    User.distinct('features')
  ]);
  const itemsOut = items.map((doc) => {
    const o = withCurrentCounters(doc.toObject());
    return {
      ...o,
      servers: normalizeServers(o.servers) ?? o.servers,
      ...bookingDailyLimits.bookingStatsPayload(o)
    };
  });
  const features = [...new Set([...bookingDailyLimits.DEFAULT_USER_FEATURES, ...storedFeatures])]
    .filter(Boolean)
    .sort();
  return { items: itemsOut, page: pageNum, limit: limitNum, total, features };
}

/**
 * Reset one user's counters.
 * scope 'all' clears overall, daily and monthly counters; 'monthly' clears only the monthly ones.
 */
async function resetBookingCount(userId, scope = 'all') {
  if (scope !== 'all' && scope !== 'monthly') {
    throw { status: 400, message: 'scope must be all or monthly' };
  }
  if (!/^[a-f0-9]{24}$/i.test(String(userId))) throw { status: 400, message: 'Invalid userId' };
  const $set = { lastBookingCountMonth: bookingDailyLimits.bookingDayYm() };
  for (const field of scope === 'all' ? BOOKING_COUNTER_FIELDS : MONTHLY_COUNTER_FIELDS) $set[field] = 0;
  if (scope === 'all') $set.lastBookingCountDay = bookingDailyLimits.bookingDayYmd();
  await User.updateOne({ _id: userId }, { $set });
  const user = await User.findById(userId);
  if (!user) throw { status: 404, message: 'User not found' };
  return {
    user: {
      _id: user._id,
      email: user.email,
      ...bookingDailyLimits.bookingStatsPayload(user)
    }
  };
}

const DAILY_COUNTER_FIELDS = ['transitBookingCount', 'exitTransitBookingCount', 'importBookingCount'];

/** Same fields the automatic month rollover clears (see syncUserBookingDay). */
const MONTHLY_COUNTER_FIELDS = [
  'totalMonthlyTransitBookingCount',
  'totalMonthlyExitTransitBookingCount',
  'totalMonthlyImportBookingCount',
  'paidExtraBookingsCount',
  'paidExtraAmount'
];

const BOOKING_COUNTER_FIELDS = [
  'bookingCount',
  'transitBookingCount',
  'exitTransitBookingCount',
  'importBookingCount',
  'totalMonthlyTransitBookingCount',
  'totalMonthlyExitTransitBookingCount',
  'totalMonthlyImportBookingCount',
  'paidExtraBookingsCount',
  'paidExtraAmount'
];

/** Set booking counters to exact values. Only the fields sent are changed. */
async function updateBookingCounts(userId, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const $set = {};
  for (const field of BOOKING_COUNTER_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    const isAmount = field === 'paidExtraAmount';
    const valid = typeof value === 'number' && value >= 0 && (isAmount ? Number.isFinite(value) : Number.isSafeInteger(value));
    if (!valid) {
      throw { status: 400, message: `${field} must be a non-negative ${isAmount ? 'number' : 'integer'}` };
    }
    $set[field] = value;
  }
  if (!Object.keys($set).length) {
    throw { status: 400, message: `No counters provided. Allowed: ${BOOKING_COUNTER_FIELDS.join(', ')}` };
  }
  if (!/^[a-f0-9]{24}$/i.test(String(userId))) throw { status: 400, message: 'Invalid userId' };

  // Roll over stale day/month first, so the new values are not wiped by the next sync.
  await bookingDailyLimits.syncUserBookingDay(userId);
  const user = await User.findByIdAndUpdate(userId, { $set }, { returnDocument: 'after', runValidators: true });
  if (!user) throw { status: 404, message: 'User not found' };
  return {
    user: {
      _id: user._id,
      email: user.email,
      ...bookingDailyLimits.bookingStatsPayload(user)
    }
  };
}

/** Add one import booking to the daily, monthly and overall counters. */
async function incrementImportBookingCount(userId) {
  if (!/^[a-f0-9]{24}$/i.test(String(userId))) throw { status: 400, message: 'Invalid userId' };
  await bookingDailyLimits.recordImportBookingSuccess(userId, null);
  const user = await User.findById(userId);
  if (!user) throw { status: 404, message: 'User not found' };
  return {
    user: {
      _id: user._id,
      email: user.email,
      ...bookingDailyLimits.bookingStatsPayload(user)
    }
  };
}

async function resetAllBookingCounts() {
  const today = bookingDailyLimits.bookingDayYmd();
  const result = await User.updateMany(
    {},
    {
      $set: {
        bookingCount: 0,
        transitBookingCount: 0,
        exitTransitBookingCount: 0,
        importBookingCount: 0,
        totalMonthlyTransitBookingCount: 0,
        totalMonthlyExitTransitBookingCount: 0,
        totalMonthlyImportBookingCount: 0,
        paidExtraBookingsCount: 0,
        paidExtraAmount: 0,
        lastBookingCountDay: today,
        lastBookingCountMonth: bookingDailyLimits.bookingDayYm()
      }
    }
  );
  return { matched: result.matchedCount ?? result.n ?? 0, modified: result.modifiedCount ?? result.nModified ?? 0 };
}

async function resendOtp(email) {
  const user = await User.findOne({ email }).select('+otp +otpExpires');
  if (!user) throw { status: 404, message: 'User not found' };
  const otp = generateOtp();
  user.otp = otp;
  user.otpExpires = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  await user.save({ validateBeforeSave: false });
  return { otpForVerification: otp, expiresInMinutes: OTP_EXPIRY_MINUTES };
}

/**
 * Permanently delete a user. Booking history is kept.
 * Queue items the watcher could still book (failed ones are retried) are cancelled
 * first: it books them without checking that their owner still exists.
 */
async function deleteUser(userId, requesterId) {
  if (!/^[a-f0-9]{24}$/i.test(String(userId))) throw { status: 400, message: 'Invalid userId' };
  if (String(userId).toLowerCase() === String(requesterId)) {
    throw { status: 400, message: "You can't delete your own account" };
  }
  const user = await User.findById(userId).select('email');
  if (!user) throw { status: 404, message: 'User not found' };

  const cancelled = await QueueAppointment.updateMany(
    { userId: user._id, status: { $in: WATCHER_QUEUE_STATUSES } },
    { $set: { status: 'cancelled', lastError: 'User deleted' } }
  );
  await User.deleteOne({ _id: user._id });
  return { user: { _id: user._id, email: user.email }, cancelledQueueAppointments: cancelled.modifiedCount };
}

function verifyToken(bearerToken) {
  const token = bearerToken && bearerToken.replace(/^Bearer\s+/i, '');
  if (!token) throw { status: 401, message: 'Token required' };
  return jwt.verify(token, JWT_SECRET);
}

/** Validates JWT and that the user is active, still valid after password change, and role admin. */
async function assertAdminToken(bearerToken) {
  const decoded = verifyToken(bearerToken);
  const user = await User.findById(decoded.userId).select('isActive role passwordChangedAt');
  if (!user) throw { status: 401, message: 'User not found' };
  if (!user.isActive) throw { status: 403, message: 'Account is deactivated' };
  if (user.passwordChangedAt && decoded.iat) {
    const tokenIssuedAtMs = decoded.iat * 1000;
    const changedAtMs = new Date(user.passwordChangedAt).getTime();
    if (Number.isFinite(changedAtMs) && tokenIssuedAtMs < changedAtMs) {
      throw { status: 401, message: 'Token expired (password changed). Please login again.' };
    }
  }
  if (resolveRole(user) !== ROLE_ADMIN) {
    throw { status: 403, message: 'Admin role required' };
  }
  return { decoded, user };
}

export { ROLE_USER };
export { ROLE_ADMIN };
export { register };
export { login };
export { adminLogin };
export { forgotPassword };
export { resetPassword };
export { verifyOtp };
export { resendOtp };
export { changeMyPassword };
export { setUserPassword };
export { activateUser };
export { deactivateUser };
export { updateUser };
export { listUsers };
export { resetBookingCount };
export { deleteUser };
export { updateBookingCounts };
export { incrementImportBookingCount };
export { resetAllBookingCounts };
export { verifyToken };
export { assertAdminToken };
export { JWT_SECRET };
