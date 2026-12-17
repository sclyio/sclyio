// Grading and ranking. Pure functions, no database access.

export function normalizeText(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*[.!?,;:]+$/, '');
}

/** Accepted answers for a short-answer question: one per line, or separated by "|". */
export function acceptedAnswers(answer) {
  return String(answer ?? '')
    .split(/\r?\n|\|/)
    .map(normalizeText)
    .filter(Boolean);
}

/**
 * Points earned automatically, or null when a person must grade it
 * (free response, or a short answer with no answer key).
 */
export function autoPoints(question, response) {
  const resp = String(response ?? '');
  if (question.type === 'mc') {
    if (question.answer === '' || question.answer === null) return null;
    return resp !== '' && resp === String(question.answer) ? question.points : 0;
  }
  if (question.type === 'short') {
    const accepted = acceptedAnswers(question.answer);
    if (!accepted.length) return null;
    return accepted.includes(normalizeText(resp)) ? question.points : 0;
  }
  return null; // long: always graded by hand
}

/** Score a set of answers. answers: Map(question_id -> {response, override_points}). */
export function scoreAttempt(questions, answers) {
  let score = 0;
  let max = 0;
  let ungraded = 0;
  const perQuestion = [];
  for (const q of questions) {
    max += q.points;
    const a = answers.get(q.id);
    const response = a?.response ?? '';
    const auto = autoPoints(q, response);
    const override = a?.override_points ?? null;
    let earned = override ?? auto;
    if (earned === null) {
      // Blank answers need no grader: they earn nothing.
      if (response.trim() === '') earned = 0;
      else ungraded += 1;
    }
    score += earned ?? 0;
    perQuestion.push({ question_id: q.id, response, auto, override, earned });
  }
  return { score: round(score), max: round(max), ungraded, perQuestion };
}

const round = (n) => Math.round(n * 100) / 100;

/**
 * Rank rows by score, highest first. Ties share the best rank (1, 2, 2, 4).
 * rows: [{score}] -> same rows with .rank added, sorted.
 */
export function rankByScore(rows) {
  const sorted = [...rows].sort((a, b) => b.score - a.score);
  let rank = 0;
  sorted.forEach((row, i) => {
    if (i === 0 || row.score !== sorted[i - 1].score) rank = i + 1;
    row.rank = rank;
  });
  return sorted;
}
