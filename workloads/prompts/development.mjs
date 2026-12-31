import {s, l} from './kit.mjs';
const MAIL = 'customer-email-thread.txt', TRIP = 'travel-itinerary.md', CODE = 'code/http-helpers.js.txt';

export default [
  // short prompt, short answer
  s('factual', 'SS', 'What is the chemical symbol for tungsten? Reply with the symbol only.', 48, {format: 'one_word', expected: 'W'}),
  s('math', 'SS', 'If 3 notebooks cost 7 pounds 50, how much do 8 notebooks cost at the same price each? Give just the amount.', 48, {format: 'number', expected: '20'}),
  s('classification', 'SS', 'Is this review positive, negative or mixed? "The room was spotless and the bed superb, but the road noise kept us awake until two." One word.', 48, {format: 'label', expected: 'mixed'}),
  s('code_generation', 'SS', 'Give me a one line shell command that counts the files ending in .log under the current folder, including subfolders. Command only.', 64, {format: 'code_line'}),
  s('json', 'SS', 'Convert to JSON with keys "city" and "temperatureC": Oslo, minus four degrees. Output the object and nothing else.', 48, {format: 'json', keys: ['city', 'temperatureC']}),
  s('debugging', 'SS', 'Why does this SQL return no rows even though some customers have no phone number? SELECT name FROM customers WHERE phone = NULL; Answer in one sentence.', 80, {format: 'one_sentence'}),
  s('rewriting', 'SS', 'Shorten this to under ten words without losing the meaning: "Due to the fact that it is currently raining, we have made the decision to postpone the match."', 48, {format: 'one_sentence', maxWords: 10}),
  s('summarization', 'SS', 'In one sentence, what is this about? "Our allotment society has raised the yearly rent from 30 to 38 pounds. The committee says the money will replace two rotten water troughs and repair the gate. Members over seventy keep the old rate. Payment is due by the first of April, and plots unpaid by May will be offered to people on the waiting list."', 80, {format: 'one_sentence'}),

  // short prompt, long answer
  s('explanation', 'SL', 'How does a hash table find a value so quickly, and what happens when two keys land in the same slot? Explain for a new programmer in about 200 words.', 320, {format: 'prose', targetWords: 200}),
  s('code_generation', 'SL', 'Write a JavaScript function that takes an array of {start, end} time ranges and merges the overlapping ones. Include input checks, comments, and four example calls with their results. Keep the code under 40 lines.', 384, {format: 'code'}),
  s('multi_step', 'SL', 'My sourdough has been dense three weeks running. I feed the starter once a day with cold water, proof the dough overnight in the fridge, and bake at 210 degrees. Go through the likely causes one by one, say how to test each, and finish with what to change first. Keep it under 230 words.', 384, {format: 'steps'}),
  s('factual', 'SL', 'Tell me how lighthouses developed from open fires to automated lamps, mentioning the important changes in lenses and light sources. About 200 words.', 320, {format: 'prose', targetWords: 200}),
  s('math', 'SL', 'I save 150 pounds at the start of every month in an account paying 4 percent a year, credited monthly. Explain how to work out the balance after one year, show the calculation month by month, and state the total interest. Keep it under 200 words.', 384, {format: 'steps'}),
  s('rewriting', 'SL', 'Expand these bullet points into a friendly cover letter of about 180 words for a part time library assistant post: two years in a charity shop; good with older customers; can work Saturdays; ran a children’s story hour as a volunteer; learning basic spreadsheets; live ten minutes away.', 320, {format: 'letter', targetWords: 180}),
  s('debugging', 'SL', 'A React component fetches a user inside useEffect with no dependency array, then stores the result in state. The browser tab becomes unresponsive and the server logs thousands of identical requests. Explain the cycle in detail and show the fixed component, including how to ignore a late response. Keep it under 200 words.', 384, {format: 'prose_and_code'}),

  // long prompt, short answer
  l('factual', 'LS', 'What time does the coach leave on the first morning of this tour? Answer with the time only.', [TRIP], 48, {format: 'time', expected: '07:20'}),
  l('extraction', 'LS', 'Pull the four booking references out of the choir schedule and list each as name: reference, one per line.', [TRIP], 96, {format: 'list'}),
  l('long_context', 'LS', 'Reading the whole exchange below, on which date did the customer say the replacement oak top and controller arrived? Date only.', [MAIL], 48, {format: 'date', expected: '11 June'}),
  l('classification', 'LS', 'Classify the mood of the final message from Fernleigh Studio in this thread as angry, neutral or pleased. Reply with the single word.', [MAIL], 48, {format: 'label', expected: 'neutral'}),
  l('math', 'LS', 'A 15 percent refund is offered in these emails. What did Fernleigh effectively pay for the desks after it, in pounds? Number only.', [MAIL], 48, {format: 'number', expected: '2499'}),
  l('json', 'LS', 'Produce JSON with "limitBytes" for MAX_BODY, MAX_PROMPT_CHARS and SSE_BUFFER as they are defined in the module printed below. Use those three names as keys.', [CODE], 96, {format: 'json', keys: ['MAX_BODY', 'MAX_PROMPT_CHARS', 'SSE_BUFFER']}),
  l('debugging', 'LS', 'A client sends the JSON array [1,2] as its request body to a server built on these helpers. Which HTTP status and error code come back?', [CODE], 64, {format: 'one_line', expected: '400 bad_json'}),
  l('multi_step', 'LS', 'You get a travel plan and an email thread. Work out which of the two mentions a lift, then say in one sentence why the lift mattered there.', [TRIP, MAIL], 80, {format: 'one_sentence'}),

  // long prompt, long answer
  l('summarization', 'LL', 'Summarise the history of order TB-4471 for a manager who has not seen the messages: what went wrong, what was promised, and what is still open. About 180 words.', [MAIL], 320, {format: 'prose', targetWords: 180}),
  l('code_explanation', 'LL', 'Please explain what hostGuard, checkBind and parseHosts protect against and how they do it, going through the code carefully. About 220 words.', [CODE], 384, {format: 'prose', targetWords: 220}),
  l('rewriting', 'LL', 'Rewrite this tour document as a one page letter to the singers’ parents that keeps the dates, costs, meeting point and safety rules. Keep it under 230 words.', [TRIP], 384, {format: 'letter'}),
  l('explanation', 'LL', 'Explain why openSse treats the first burst of data differently from later writes, and what would happen to a slow reader. Base it on the source below; around 180 words.', [CODE], 320, {format: 'prose', targetWords: 180}),
  l('code_generation', 'LL', 'Write tests with node:test for readJson from the following file: a valid object, an empty body, a broken string and a body over the limit. Fake the request object. Keep the code under 40 lines.', [CODE], 384, {format: 'code'}),
  l('long_context', 'LL', 'Read the itinerary and then the supplier emails. Each contains a timing risk that could upset somebody. Describe both risks, how likely they look, and one precaution for each, in about 200 words.', [TRIP, MAIL], 384, {format: 'prose', targetWords: 200}),
  l('extraction', 'LL', 'Make a day by day table of this tour with departure times, places where the choir performs, meals provided and anything members must pay or carry. Keep every cell to a few words.', [TRIP], 384, {format: 'table'}),
];
