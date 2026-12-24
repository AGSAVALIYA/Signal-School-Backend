// Indian mobile numbers arrive as 98765 43210, 098765…, 91…, or +91…: all the same phone. They are stored as the bare
// ten digits, so one person cannot get two accounts and can log in however they type it. Other numbers keep their form.
const normalizePhone = (value) => {
  const digits = String(value ?? '').replace(/[^\d+]/g, '');
  return digits.match(/^(?:\+?91|0)?([6-9]\d{9})$/)?.[1] ?? (digits || null);
};

// Every spelling an account saved before numbers were normalised may have.
const phoneVariants = (value) => {
  const phone = normalizePhone(value);
  if (!phone || phone.replace(/\D/g, '').length < 6) return [];
  return /^[6-9]\d{9}$/.test(phone) ? [phone, `+91${phone}`, `91${phone}`, `0${phone}`] : [phone];
};

// 8 to 15 digits, however they are written. No Indian number begins with 1: 1234567890 was typed to get past the box.
const isPhone = (value) => /^\+?[\d\s-]{8,16}$/.test(value) && !/^1\d{9}$/.test(value.replace(/\D/g, ''));

module.exports = { normalizePhone, phoneVariants, isPhone };
