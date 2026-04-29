'use strict';

// Kamus jawaban quiz Rhuna Portal.
// Match by `description` (substring/regex) supaya tetap valid kalau taskGuid berubah.
// `answer` HARUS exact match dengan salah satu opsi di task.arguments.options.
const QUIZ_ANSWERS = [
  { match: /UNTOLD\s+Festival/i,           answer: '400,000+'        }, // Q1
  { match: /stablecoin\s+volume/i,         answer: '$46 trillion'    }, // Q2
  { match: /events\s+has\s+Rhuna\s+powered/i, answer: '165+'         }, // Q3
  { match: /fee\s+vendors\s+pay/i,         answer: '2.5\u20133.5%'   }, // Q4 (en-dash)
  { match: /transaction\s+settle/i,        answer: 'Under 1 second'  }, // Q5
];

function findQuizAnswer(task) {
  if (!task) return null;
  const desc = task.description || '';
  for (const item of QUIZ_ANSWERS) {
    if (item.match.test(desc)) return item.answer;
  }
  return null;
}

module.exports = { findQuizAnswer, QUIZ_ANSWERS };
