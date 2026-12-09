/**
 * Meta's own error, kept whole: the title, code, subcode and trace id say exactly what Meta
 * refused and let support quote it to Meta, where the one-line message alone often does not.
 *
 * The ad builders turn Meta's reply into a string and the caller re-throws it as a new Error,
 * so the detail travels on that Error as `metaErrorDetail` and wins over anything else here.
 */
function metaErrorDetail(err) {
  if (err?.metaErrorDetail) return err.metaErrorDetail;
  const e = err?.response?.data?.error ?? {};
  return {
    message: e.error_user_msg || e.message || err?.message || null,
    title: e.error_user_title ?? null,
    code: e.code ?? null,
    subcode: e.error_subcode ?? null,
    fbtraceId: e.fbtrace_id ?? null,
  };
}

module.exports = { metaErrorDetail };
