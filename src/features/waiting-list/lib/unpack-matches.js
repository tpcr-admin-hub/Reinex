/**
 * Opens the packed answer of GET /api/waiting-list-matches (packWaitingListMatches in
 * api/_shared/waiting-list-matching.js): one whole candidate for each person of each template
 * (`template_matches`, by template id) and of each free hour (`candidates`), in the order they were sent.
 */
export function unpackWaitingListMatches(payload) {
  const people = payload?.people || [];
  const fits = payload?.fits || [];
  const open = ({ waiting, ...place }) => (waiting || []).map(([person, fit]) => ({ ...place, ...people[person], ...fits[fit] }));
  return {
    template_matches: Object.fromEntries(Object.entries(payload?.templates || {}).map(([id, place]) => {
      const candidates = open(place);
      return [id, { count: candidates.length, candidates }];
    })),
    candidates: (payload?.hours || []).flatMap(open),
  };
}
