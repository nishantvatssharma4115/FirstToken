import {s, l} from './kit.mjs';
const MANUAL = 'product-manual.md', STORY = 'short-story.md', CODE = 'code/history.js.txt';

export default [
  // short prompt, short answer
  s('factual', 'SS', 'In which country is the city of Valparaíso? Answer with the country name only.', 48, {format: 'one_word', expected: 'Chile'}),
  s('math', 'SS', 'What is 17 percent of 2,400? Just the number.', 48, {format: 'number', expected: '408'}),
  s('classification', 'SS', 'Sort this into fruit, vegetable or grain as a cook would: barley. Single word.', 48, {format: 'label', expected: 'grain'}),
  s('code_explanation', 'SS', 'In one sentence, what does the Python slice items[::-1] give you?', 64, {format: 'one_sentence'}),
  s('extraction', 'SS', 'Which two email addresses appear here? "Send the form to intake@brightwell.example and copy in m.osei@brightwell.example, not the general inbox." List them, one per line.', 64, {format: 'list'}),
  s('json', 'SS', 'As a JSON array of strings and nothing else, give the weekdays on which a shop is open if it closes on Sunday and Monday.', 64, {format: 'json', length: 5}),
  s('multi_step', 'SS', 'Take 48, halve it, add 9, then divide the result by 3. Reply with the final number only.', 48, {format: 'number', expected: '11'}),

  // short prompt, long answer
  s('explanation', 'SL', 'My landlord says the damp on my bedroom wall is condensation, not a leak. Explain the difference, how each one forms, and the signs I can check myself. About 200 words.', 320, {format: 'prose', targetWords: 200}),
  s('code_generation', 'SL', 'Write a Python command line tool that reads a CSV of names and birthdays and prints who has a birthday in the next 30 days, handling the turn of the year and bad rows. Include comments. Keep the code under 40 lines.', 384, {format: 'code'}),
  s('factual', 'SL', 'Describe the water cycle, including evaporation, transpiration, condensation, precipitation and groundwater, and say how a paved city changes it. Around 180 words.', 320, {format: 'prose', targetWords: 180}),
  s('debugging', 'SL', 'A nightly C program appends to a buffer of 64 bytes using strcat with user names of any length. It usually works and occasionally crashes far from that line. Explain why in detail and give a safe version with truncation handling. Keep it under 200 words.', 384, {format: 'prose_and_code'}),
  s('rewriting', 'SL', 'Turn this blunt message into a constructive piece of written feedback for a colleague, about 150 words, with one example of what good would look like: "Your reports are too long, nobody reads them, the conclusion is buried on page six and you keep changing the chart colours."', 320, {format: 'prose', targetWords: 150}),
  s('multi_step', 'SL', 'We are moving a two person office across town on a Friday with one hired van. List the tasks for the two weeks before, the day itself and the Monday after, in order, noting which ones depend on others. Keep it under 220 words.', 384, {format: 'list'}),
  s('math', 'SL', 'Explain with a worked example how to find the area and perimeter of an L shaped floor that is 6 m by 5 m with a 2 m by 3 m corner removed, then work out how many 30 cm square tiles to buy with 10 percent spare. Keep it under 200 words.', 320, {format: 'steps'}),
  s('summarization', 'SL', 'Expand and organise these scattered facts into a short briefing of about 160 words for new volunteers at a food bank: open Tuesdays and Fridays 10 to 1; arrive 9.30; never promise a parcel before the voucher is checked; lift with knees; dates rotate oldest to front; tea for visitors; record dietary needs; fire exit by the freezer.', 320, {format: 'headings', targetWords: 160}),

  // long prompt, short answer
  l('factual', 'LS', 'How many minutes does a full regeneration take on the softener described here? Number only.', [MANUAL], 48, {format: 'number', expected: '45'}),
  l('math', 'LS', 'My test strip reads 12 grains per gallon. Using the owner’s manual below, what hardness in ppm should I enter? Round to a whole number and reply with it alone.', [MANUAL], 48, {format: 'number', expected: '205'}),
  l('debugging', 'LS', 'The display on my unit shows E2 and we have been away for a week. Do I need to do anything? Check the guide that follows and answer in one sentence.', [MANUAL], 80, {format: 'one_sentence'}),
  l('long_context', 'LS', 'In the story that follows, roughly how many passengers a day did Mrs Carraway count at the halt? One word or number.', [STORY], 48, {format: 'number', expected: '9'}),
  l('classification', 'LS', 'Would you call the ending of this piece of fiction hopeful, bleak or unresolved? Pick one label and add no explanation.', [STORY], 48, {format: 'label'}),
  l('json', 'LS', 'Give the VERSION, MAX_RECORDS and MAX_BYTES constants from this history module as a JSON object, evaluating any multiplication. No other text.', [CODE], 80, {format: 'json', keys: ['VERSION', 'MAX_RECORDS', 'MAX_BYTES']}),
  l('extraction', 'LS', 'Name the metrics accepted by the METRIC_SET in the file below, comma separated on one line.', [CODE], 64, {format: 'one_line', expected: 'firstTextMs, waitMs, totalMs'}),

  // long prompt, long answer
  l('summarization', 'LL', 'Condense this handbook into a quick reference card a household can stick inside the cupboard door: setup, salt, and what to do when something is wrong. At most 200 words.', [MANUAL], 320, {format: 'headings', targetWords: 200}),
  l('code_explanation', 'LL', 'Talk a junior developer through the sanitize function in this code and why a saved record is rebuilt field by field instead of being trusted. About 200 words.', [CODE], 384, {format: 'prose', targetWords: 200}),
  l('rewriting', 'LL', 'Retell the following story from the point of view of Emlyn, the surveyor, in the first person, keeping the main events. About 230 words.', [STORY], 384, {format: 'prose', targetWords: 230}),
  l('explanation', 'LL', 'What is the clock doing in this story as a symbol, and how does its meaning shift between the first paragraph and the last? Argue it from details in the text, in about 200 words.', [STORY], 320, {format: 'prose', targetWords: 200}),
  l('code_generation', 'LL', 'Based on the source file below, write a sanitizeSettings function in the same style that accepts only workers from 1 to 64 and a boolean dropLate, returning null otherwise, plus six tests. Keep the code under 40 lines.', [CODE], 384, {format: 'code'}),
  l('long_context', 'LL', 'A neighbour borrowed both of these, a softener manual and a short story. For each, describe one thing a person maintains, how they look after it and what goes wrong if they do not. About 180 words.', [MANUAL, STORY], 320, {format: 'prose', targetWords: 180}),
  l('multi_step', 'LL', 'Our water feels hard again this week. Using the instructions that follow, give me a diagnosis plan in order: each check, what result to expect, and what to do next for each result. Keep it under 220 words.', [MANUAL], 384, {format: 'steps'}),
  l('debugging', 'LL', 'Suppose a saved record in the history file shows up as dropped after loading. Go through the validation rules shown below and list every way a record can be rejected, then suggest how to log the reason safely. Keep it under 220 words.', [CODE], 384, {format: 'list'}),
];
