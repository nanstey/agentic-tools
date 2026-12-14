if (!(type in BM_TYPES)) return bad(`unknown type ${JSON.stringify(w.type)}`);
if (typeof w.locale !== "string" || !w.locale) return bad("no locale");
