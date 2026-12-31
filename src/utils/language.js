const { AsyncLocalStorage } = require('node:async_hooks');
const { z } = require('zod');
const { literal } = require('sequelize');

const LANGUAGES = ['en', 'hi', 'mr', 'gu'];

// The language of the app that asks (Accept-Language), wherever a query needs it: lists show the names of children in it.
const asked = new AsyncLocalStorage();
const languageOfRequest = (req, _res, next) => {
  const wanted = String(req.headers['accept-language'] ?? '').slice(0, 2);
  asked.run(LANGUAGES.includes(wanted) ? wanted : 'en', next);
};
const language = () => asked.getStore() ?? 'en';

// SQL for the name of a child in that language, else as it was entered. `alias`: of the table students. For showing only: lists are
// sorted, and children are found again, by the name that was entered.
const childName = (alias) => `coalesce(nullif(${alias}.name_translations->>'${language()}', ''), ${alias}.name)`;
// The same as an attribute of an included Student.
const childNameAttribute = () => [literal(childName('"Student"')), 'name'];
// SQL for all names of a child in one text, to search in.
const childNames = (alias) => `concat_ws(' ', ${alias}.name, ${LANGUAGES.map((l) => `${alias}.name_translations->>'${l}'`).join(', ')})`;

// { mr: '…' } from a form. Empty ones are left out: there the name itself is shown.
const translationsOf = (longest) =>
  z
    .partialRecord(z.enum(LANGUAGES), z.string().trim().max(longest).nullable())
    .transform((all) => Object.fromEntries(Object.entries(all).filter(([, s]) => s)))
    .optional();

module.exports = { LANGUAGES, languageOfRequest, language, childName, childNameAttribute, childNames, translationsOf };
