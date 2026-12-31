import {s, l} from './kit.mjs';
const MEET = 'meeting-transcript.txt', LAB = 'lab-procedure.md', CODE = 'code/queue-config.js.txt';

export default [
  // short prompt, short answer
  s('factual', 'SS', 'Which planet in our solar system has the shortest day? Answer with one word.', 48, {format: 'one_word', expected: 'Jupiter'}),
  s('math', 'SS', 'A train covers 210 kilometres in 2 hours and 30 minutes. What is its average speed in kilometres per hour? Reply with the number only.', 48, {format: 'number', expected: '84'}),
  s('classification', 'SS', 'Label this support message as billing, technical, or delivery: "The app closes itself every time I try to upload a photo of my receipt, even after reinstalling." Answer with the label only.', 48, {format: 'label', expected: 'technical'}),
  s('debugging', 'SS', 'This Python function should return the largest value in a list, but it returns 0 for [-5, -2, -9]. In one sentence, why?\n\ndef biggest(xs):\n    best = 0\n    for x in xs:\n        if x > best:\n            best = x\n    return best', 80, {format: 'one_sentence'}),
  s('extraction', 'SS', 'From this note, give only the date and time of the appointment: "Hi Ruben, the boiler engineer can do Thursday 18 June between 2 and 4 in the afternoon. Someone needs to be in. The visit costs 85 pounds."', 48, {format: 'one_line'}),
  s('rewriting', 'SS', 'Make this sentence polite enough to send to a neighbour, and keep it to one sentence: "Your hedge is all over my path again, cut it."', 64, {format: 'one_sentence'}),
  s('json', 'SS', 'Turn this into a JSON object with the keys "item", "quantity" and "colour": three navy cushions. Output only the JSON.', 64, {format: 'json', keys: ['item', 'quantity', 'colour']}),
  s('code_explanation', 'SS', 'What does the JavaScript expression [...new Set(names)].length compute? Answer in one short sentence.', 64, {format: 'one_sentence'}),

  // short prompt, long answer
  s('explanation', 'SL', 'Explain to a curious fourteen year old why the sky is blue at midday and red at sunset. Write about 200 words.', 320, {format: 'prose', targetWords: 200}),
  s('code_generation', 'SL', 'Write a Python class for a bank account with deposit, withdraw and transfer methods. Withdrawals that would overdraw must raise an error. Add docstrings and a short usage example. Keep the code under 40 lines.', 384, {format: 'code'}),
  s('multi_step', 'SL', 'I have four hours on Saturday to repaint a small bedroom, including moving furniture and drying time between two coats. Plan it step by step with a time for each step, then list what I must buy the day before. Keep it under 230 words.', 384, {format: 'list', targetWords: 220}),
  s('factual', 'SL', 'Give me an overview of how vaccines train the immune system, covering antigens, antibodies and memory cells, and why a booster is sometimes needed. Around 200 words.', 320, {format: 'prose', targetWords: 200}),
  s('debugging', 'SL', 'Our Node script reads 500 files with fs.readFile inside a forEach loop that uses an async callback, then prints "done" straight away, and sometimes fails with EMFILE. Explain both problems in detail and show a corrected version that reads at most ten files at once. Keep it under 200 words.', 384, {format: 'prose_and_code'}),
  s('rewriting', 'SL', 'Rewrite the following as a warm, clear notice for residents, of about 150 words, with a heading and a list of what to do: "Water off Weds 9 to 3, pipe work, fill kettles before, lift may also be out, sorry, ring the office if you have medical need, dont use washing machines till water runs clear after."', 320, {format: 'prose_and_list', targetWords: 150}),
  s('math', 'SL', 'A shop buys lamps at 16 pounds each, sells the first 40 at 29 pounds and the remaining 20 at a 30 percent discount. Work out the revenue, total cost, profit and profit margin, showing and explaining every step. Keep it under 200 words.', 320, {format: 'steps'}),
  s('summarization', 'SL', 'Here are rough notes from a parents evening. Turn them into a structured summary with headings, expanding each point into full sentences, about 180 words: reading much better since January; times tables still shaky past 6; very helpful with younger children; often forgets PE kit; asks good questions in science; handwriting rushed when tired; school trip 14 June needs a form; suggests ten minutes of practice most evenings.', 320, {format: 'headings', targetWords: 180}),

  // long prompt, short answer
  l('long_context', 'LS', 'Who in this meeting agreed to phone the plumber? Answer with the name only.', [MEET], 48, {format: 'one_word', expected: 'Sunita'}),
  l('extraction', 'LS', 'List every price in pounds that is mentioned in the bakery minutes below, each followed by two or three words saying what it is for, one per line and nothing else.', [MEET], 96, {format: 'list'}),
  l('classification', 'LS', 'Is the van problem in these minutes resolved, partly resolved, or unresolved at the end of the meeting? Reply with one of those three labels and nothing more.', [MEET], 48, {format: 'label'}),
  l('math', 'LS', 'A student titrated 200 mL with 0.0250 mol/L thiosulfate and used 9.40 mL in total. Using the procedure that follows, what is the dissolved oxygen in mg/L? Give the number and unit only.', [LAB], 48, {format: 'number_unit', expected: '9.4 mg/L'}),
  l('json', 'LS', 'Return a JSON object with the keys "maxHoursBeforeTitration", "bottleVolumeMl" and "inversions" taken from procedure WQ-07 below. JSON only.', [LAB], 64, {format: 'json', keys: ['maxHoursBeforeTitration', 'bottleVolumeMl', 'inversions']}),
  l('debugging', 'LS', 'If a caller passes {workers: 0} to the configuration code shown here, which function call rejects it, and which lower limit does it enforce? Answer in one sentence.', [CODE], 80, {format: 'one_sentence'}),
  l('factual', 'LS', 'According to our lab sheet, which reagent in this experiment contains sodium azide, and where must the waste go? Two short sentences at most.', [LAB], 80, {format: 'prose', maxSentences: 2}),
  l('multi_step', 'LS', 'Two documents follow, bakery minutes and a lab procedure. First find which one has a numbered safety section, then give its heading number. Answer with the number only.', [MEET, LAB], 48, {format: 'number', expected: '3'}),

  // long prompt, long answer
  l('summarization', 'LL', 'Write the minutes that should be circulated after this meeting: decisions, then actions with owner and date, then open points. About 220 words.', [MEET], 384, {format: 'headings', targetWords: 220}),
  l('code_explanation', 'LL', 'Walk me through how validateConfig and mergeConfig work in the queue code below, including what happens to the older cap setting. Explain step by step in about 200 words.', [CODE], 384, {format: 'steps', targetWords: 200}),
  l('rewriting', 'LL', 'Turn sections 5 and 6 of this procedure into a plain checklist a first year student can tick off on the river bank and at the bench. Keep every quantity. Stay under 230 words.', [LAB], 384, {format: 'checklist'}),
  l('explanation', 'LL', 'Why does this method fix the oxygen in the bottle before the sample leaves the river? Explain the chemistry and what would go wrong without that step, in roughly 180 words, using the document.', [LAB], 320, {format: 'prose', targetWords: 180}),
  l('code_generation', 'LL', 'Using only what you can learn from this excerpt, write node:test cases for mergeConfig: keeping old settings, switching policy, and refusing a params array. Code only. Keep the code under 40 lines.', [CODE], 384, {format: 'code'}),
  l('long_context', 'LL', 'Comparing the two records below, describe how each one handles responsibility and deadlines: who is named, what has a time limit, and where something could slip through. Write about 200 words.', [MEET, LAB], 384, {format: 'prose', targetWords: 200}),
  l('multi_step', 'LL', 'Plan the week of 9 to 13 November for the bakery. First pull out every commitment from the transcript, then order them by day, then point out any clash. Show each stage. Keep it under 220 words.', [MEET], 384, {format: 'steps'}),
  l('extraction', 'LL', 'Extract all the acceptance limits, temperatures, times and volumes in the following method into a table with columns for value, what it applies to and section number. Limit the table to the twelve most important rows.', [LAB], 384, {format: 'table'}),
];
