// The built-in mixed set. Real prompts, written for this page. All people, places and companies are made up.
// Prompt length and answer length vary separately: number 5 is short to read and long to answer, number 6 the other way round.
const MINUTES = `Minutes of the allotment committee, Tuesday 9 March

Present: Rosa Hale (chair), Imran Doyle (treasurer), Petra Lind, Sam Okafor, and nine plot holders. Apologies from Judith Marsh.

1. Water. Rosa reported that the lower tap has leaked since the frost in January. The water bill for the winter quarter was 214 pounds, compared with 131 pounds a year ago. Imran had asked two plumbers for a price. One offered to replace the tap for 180 pounds, the other to replace the tap and the ten metres of pipe behind it for 460 pounds. Petra said the pipe is older than she is and will fail next. Sam asked whether members could do the digging themselves, which would lower the second price by about 120 pounds. After some discussion the meeting chose the second offer, with the digging done by members. Sam will organise a digging day on Saturday 27 March. Until the work is done, the lower tap is to be closed after use at the main valve next to the shed, not only at the tap itself.

2. Waiting list. There are 23 names on the waiting list and three free plots. Plot 14 is in good condition. Plots 8 and 31 are covered in brambles. Judith had suggested by letter that overgrown plots be offered at half rent for the first year. Several members were against it, because they had cleared their own plots without any help. Rosa pointed out that both plots have been empty for more than two years and that half a rent is more than none. The meeting voted 8 to 4 in favour, for one year only. Petra will write to the first five people on the list before the end of March.

3. The shed. The shed roof was repaired in the autumn, but the lock is broken again. Two spades and the good wheelbarrow are missing. Nobody believes they were stolen by a stranger, because the gate was locked. Members are asked to look in their own sheds. If nothing has turned up by the next meeting, Imran will buy one wheelbarrow, for at most 90 pounds. A new lock with a number code will be fitted. The code will be sent by post and not by the group chat, since the chat has members who left years ago.

4. Bonfires. A neighbour from Mill Lane complained in writing about smoke on two Sunday afternoons in February. The rules of the site allow fires from November to March, but only after four o'clock, and never in an east wind. Sam admitted that one of the fires was his and offered to call on the neighbour. The committee did not want to change the rules. A sign with the rules will be put up next to the gate. Petra will paint it.

5. Summer party. The party will be on Saturday 19 June from three o'clock. The band from last year is not available. Rosa knows a trio that plays for food. Each plot brings one dish. Imran warned that the party cost 75 pounds more than it earned last year and asked for a fixed budget. The meeting agreed on 150 pounds. Volunteers for the tables and the tent should speak to Rosa.

6. Any other business. A plot holder asked if bees may be kept on the site. Nobody knew whether the insurance covers it. Imran will ask the insurer and report back. Another member reminded everybody that the compost heap is not a rubbish tip, and that he had taken out a radio, two boots and most of a chair.

Next meeting: Tuesday 11 May at seven o'clock in the library.`;
const LETTER = `Dear Ms Lindqvist,

Thank you for choosing the Harbour Street Language School. We are pleased to confirm your place in the evening course Portuguese for Beginners, group B. The course runs for twelve weeks. The first lesson is on Monday 13 September at half past six, and lessons take place every Monday and Thursday in room 4 on the second floor.

To keep your place, please return the signed enrolment form by Friday 20 August. The course fee is 340 pounds. You can pay it in one amount by 31 August, or in two halves. If you choose two halves, the first is due on 31 August and the second on 15 October. Students who have received a bursary should send us the letter of award before 27 August, because we cannot take it into account afterwards.

The course book is not included in the fee. You may order it through the school until 3 September at a reduced price of 22 pounds. After that date please buy it in a bookshop. Used copies are fine, as long as they are the third edition. The exercises have changed since the second.

If you are not sure that you are in the right group, you are welcome to take our short placement test. It is offered on 1 and 2 September between four and seven o'clock, and no appointment is needed. Please bring this letter with you.

You can cancel free of charge until 6 September. If you cancel later, but before the second lesson, we keep 60 pounds for our costs. After the second lesson we cannot return the fee, except in case of serious illness. A change to another group is possible at any time, provided that there is a free place.

At the end of the course you can take an examination, which is optional. It takes place on Saturday 11 December. Registration closes on 12 November, and the examination fee of 45 pounds is due on the same day.

The building closes at a quarter to ten. The entrance on Harbour Street is locked after seven, so if you arrive late, please ring the bell at the side door on Cooper's Yard.

We look forward to meeting you.

Yours sincerely,
Adaeze Whitcombe
Student office`;
export const MIXED_SET = [
  {title: 'Plan a dinner', maxTokens: 160, prompt: 'I have four guests on Friday. One is vegetarian and one cannot eat nuts. I have one oven and about two hours. Suggest a starter, a main course and a dessert, with one sentence on each about what to prepare in advance.'},
  {title: 'Summarise the minutes', maxTokens: 140, prompt: `Summarise these minutes in five short bullet points for somebody who could not come. Name the people who have to do something.\n\n${MINUTES}`},
  {title: 'Fix a sentence', maxTokens: 40, prompt: 'Correct the grammar and reply with the corrected sentence only: "Me and him was going to the station when it start raining."'},
  {title: 'Convert a recipe', maxTokens: 48, prompt: 'A recipe for 4 people needs 300 g of flour, 2 eggs and 150 ml of milk. How much of each do I need for 6 people? Answer in one line.'},
  {title: 'Explain a rainbow', maxTokens: 280, prompt: 'Explain how a rainbow forms, and why the colours are always in the same order. Write about 180 words for a curious twelve year old.'},
  {title: 'Find the dates in a letter', maxTokens: 64, prompt: `By which date must I return the signed form, and until when can I cancel free of charge? Answer with the two dates only.\n\n${LETTER}`},
  {title: 'Name a bakery', maxTokens: 40, prompt: 'Suggest three names for a small bakery next to a railway station. Names only, separated by commas.'},
  {title: 'Check a number', maxTokens: 48, prompt: 'Is 91 a prime number? Answer yes or no, then give the reason in one sentence.'},
];
export const wordCount = text => text.trim().split(/\s+/).filter(Boolean).length;
