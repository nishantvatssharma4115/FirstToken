# Incident review: checkout outage at Marrowfield Grocers online shop

Review ID IR-0231. Date of incident: Saturday 12 September. Severity: 1. Authors: platform team. This review is blameless. It describes what the system and the people did with the information they had at the time.

## Summary

Customers could not complete payment for 47 minutes, from 10:14 to 11:01. About 1,900 checkout attempts failed. No card was charged twice. Orders already placed were not affected. The cause was a connection pool in the order service that filled up when the address lookup provider became slow. The order service waited for the lookup with no time limit, while holding a database connection.

## Background

The checkout page calls the order service. The order service opens a database transaction, reserves stock, asks the address lookup provider to check the postcode, then writes the order. The pool holds 40 database connections per instance, and three instances run in production. The address check was added in August. It was placed inside the transaction because the validated address is written in the same row as the order.

## Timeline (all times local)

09:50 Weekly promotion email is sent to 84,000 subscribers.
10:05 Traffic to checkout reaches about three times the normal Saturday level.
10:09 The address provider's response time rises from about 200 ms to 8 seconds. We learned this afterwards from our own logs; the provider's status page showed no problem until 10:40.
10:14 First checkout errors. All 120 connections across the three instances are in use.
10:17 The error rate alert fires. It pages the on call engineer, Tamsin.
10:21 Tamsin acknowledges. The dashboard shows database connections at the limit, so she suspects the database.
10:28 Tamsin restarts the order service. Errors stop for about ninety seconds, then return.
10:33 A second engineer, Kofi, joins. He checks the database itself: processor use is 11 percent and there are no slow queries.
10:41 Kofi takes a thread dump and finds that most request threads are waiting on the address provider.
10:48 The team decides to turn off the address check. There is no switch for it, so Kofi prepares a code change.
10:58 The change is deployed.
11:01 Error rate returns to normal.
11:30 Customer service sends an apology with a voucher to affected customers who left an email address.

## Root cause

A slow dependency was called while holding a scarce resource, with no time limit on the call. Under normal speed this was invisible: each connection was held for about a quarter of a second. At 8 seconds per call, 120 connections can serve only about 15 checkouts per second, and demand at that time was around 25 per second. The queue for connections grew until requests timed out.

## What went well

The error alert fired within three minutes of the first failure. No data was lost or duplicated, because the stock reservation and the order are written in one transaction. Once the thread dump was taken, the cause was clear within minutes.

## What went badly

The first hypothesis was the database, because the dashboard showed the symptom and not the cause. We had no graph of response time for the address provider. There was no way to disable the check without a deployment. The restart cost seven minutes and removed evidence. The promotion email was not on the engineering calendar.

## Actions

1. Set a 1 second time limit on the address call and continue with an unvalidated address if it fails. Owner: Kofi. Due 18 September.
2. Move the address check outside the database transaction. Owner: Tamsin. Due 2 October.
3. Add a feature flag to turn the check off. Owner: Ravi. Due 25 September.
4. Graph latency and errors for every external dependency, with an alert at 2 seconds. Owner: platform team. Due 16 October.
5. Add marketing sends to the shared engineering calendar, with expected volume. Owner: Hollis. Due 21 September.
6. Add "take a thread dump before restarting" to the runbook. Owner: Tamsin. Done 13 September.

## Open questions

Should checkout ever depend on a third party for anything other than payment? Should the pool be smaller, so that failures appear sooner and are easier to read? We did not agree on either point in the review and will return to them in October.
