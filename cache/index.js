const debug = require("debug")("cache");
const fs = require("fs");
const readline = require("readline");
const { chain } = require("lodash");
const {
  auth: googleAuth,
  calendar: googleCalendar,
} = require("@googleapis/calendar");

const { parseEvent } = require("../utils/parse");
const {
  CREDENTIALS_PATH,
  tokenPath,
  syncTokenPath,
  eventsPath,
  parsedEventsPath,
} = require("../utils/paths");

const SCOPES = ["https://www.googleapis.com/auth/calendar"];
const calendarApi = googleCalendar("v3");

// errors

// strip sensitive request details (refresh_token, client_secret, auth headers) from gaxios/googleapis errors before logging
const sanitizeError = (err) => {
  if (!err || typeof err !== "object") {
    return err;
  }

  const safe = {
    message: err.message,
    code: err.code,
    errno: err.errno,
    stack: err.stack,
  };

  if (err.response) {
    safe.response = {
      status: err.response.status,
      statusText: err.response.statusText,
      data: err.response.data,
    };
  }

  return safe;
};

// tokens

const storeToken = ({ calendar }, token) => {
  const fileName = tokenPath(calendar);

  fs.writeFileSync(fileName, JSON.stringify(token, null, 2));
  debug("Token stored in:", fileName);
};

const storeSyncToken = ({ calendar }, token) => {
  const fileName = syncTokenPath(calendar);

  const time = new Date().getTime();
  fs.writeFileSync(fileName, JSON.stringify({ token, time }, null, 2));
  debug("Sync token stored in:", fileName);
};

const getSyncToken = ({ calendar }) => {
  const fileName = syncTokenPath(calendar);

  if (fs.existsSync(fileName)) {
    return require(fileName).token;
  }

  return null;
};

const getNewToken = ({ calendar }, oauth2Client, callback) => {
  if (!process.stdin.isTTY) {
    return callback(
      new Error(
        `no stored token for "${calendar}" and cannot prompt non-interactively; run \`timav cache\` in a terminal to authorize`,
      ),
    );
  }

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
  });

  console.log("Authorize this app by visiting this url:", authUrl);
  console.log(
    "After authorizing, you'll be redirected to localhost (which won't load).",
  );
  console.log(
    "Copy the full URL (or just the 'code' parameter) from the URL bar and paste it below.",
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  rl.question("Paste the URL or code here: ", (input) => {
    rl.close();

    let code = input.trim();
    try {
      const url = new URL(code);
      code = url.searchParams.get("code") || code;
    } catch (_) {}

    oauth2Client.getToken(code, (err, token) => {
      if (err) {
        debug(
          "Error while trying to retrieve access token:",
          sanitizeError(err),
        );
        return callback(err);
      }

      try {
        oauth2Client.credentials = token;
        storeToken({ calendar }, token);
      } catch (storeErr) {
        return callback(storeErr);
      }

      callback(null, oauth2Client);
    });
  });
};

// auth

const authorize = ({ calendar }, credentials, callback) => {
  if (
    !credentials ||
    !credentials.installed ||
    !credentials.installed.client_id ||
    !credentials.installed.client_secret
  ) {
    return callback(
      new Error(
        `Invalid credentials file ${CREDENTIALS_PATH}: expected installed.client_id and installed.client_secret`,
      ),
    );
  }

  const oauth2Client = new googleAuth.OAuth2({
    clientId: credentials.installed.client_id,
    clientSecret: credentials.installed.client_secret,
    redirectUri: "http://localhost",
  });

  fs.readFile(tokenPath(calendar), (err, token) => {
    if (err) {
      getNewToken({ calendar }, oauth2Client, callback);
    } else {
      let parsedToken;
      try {
        parsedToken = JSON.parse(token);
      } catch (parseErr) {
        return callback(parseErr);
      }

      oauth2Client.credentials = parsedToken;
      callback(null, oauth2Client);
    }
  });
};

// calendar

const getCalendars = (auth, callback) => {
  calendarApi.calendarList.list({ auth }, callback);
};

// events

const getEvents = ({ auth, calendarId, pageToken, syncToken }, callback) => {
  const config = {
    calendarId,
    auth,
    maxResults: 100,
    singleEvents: true,
  };

  if (pageToken) {
    config.pageToken = pageToken;
  }

  if (syncToken) {
    config.syncToken = syncToken;
  }

  calendarApi.events.list(config, callback);
};

const getAllEvents = (
  { auth, calendarId, pageToken, syncToken, allEvents },
  callback,
) => {
  allEvents = allEvents || [];

  debug("Downloading page:", { pageToken, syncToken });

  getEvents({ auth, calendarId, pageToken, syncToken }, (err, response) => {
    if (err) {
      // propagate up to the promise's reject so the CLI can exit non-zero
      return callback(err);
    }

    const nextAllEvents = allEvents.concat(response.data.items);

    if (!response.data.nextPageToken) {
      return callback(null, {
        events: nextAllEvents,
        syncToken: response.data.nextSyncToken,
      });
    }

    getAllEvents(
      {
        auth,
        calendarId,
        pageToken: response.data.nextPageToken,
        syncToken,
        allEvents: nextAllEvents,
      },
      callback,
    );
  });
};

const storeEvents = ({ calendar }, events) => {
  const fileName = eventsPath(calendar);

  fs.writeFileSync(fileName, JSON.stringify(events, null, 2));
  debug("Events stored in:", fileName);
};

const storeParsedEvents = ({ calendar }, events) => {
  const fileName = parsedEventsPath(calendar);

  fs.writeFileSync(fileName, JSON.stringify(events, null, 2));
  debug("Parsed events stored in:", fileName);
};

const getStoredEvents = ({ calendar }) => {
  const fileName = eventsPath(calendar);

  if (fs.existsSync(fileName)) {
    return require(fileName);
  }

  return [];
};

// main

module.exports = (options) => {
  return new Promise((resolve, reject) => {
    // log unconditionally to stderr (visible in journalctl without DEBUG=*) and
    // reject so the CLI can exit non-zero and OnFailure= notifications fire
    const fail = (err) => {
      const status = err && (err.code || (err.response && err.response.status));

      if (Number(status) === 410) {
        console.error(
          `Sync token for "${options.calendar}" is no longer valid (410 GONE). ` +
            `Delete ${syncTokenPath(options.calendar)} and re-run to force a full re-sync.`,
        );
      }

      console.error("Error while caching:", sanitizeError(err));
      reject(err);
    };

    let credentials;
    try {
      credentials = require(CREDENTIALS_PATH);
    } catch (err) {
      return fail(err);
    }

    authorize({ calendar: options.calendar }, credentials, (err, auth) => {
      if (err) {
        return fail(err);
      }

      getCalendars(auth, (err, res) => {
        if (err) {
          return fail(err);
        }

        let calendar;
        let prevSyncToken;
        try {
          calendar = res.data.items.find(
            ({ summary }) => summary === options.calendar,
          );

          if (!calendar) {
            return fail(
              new Error(`no matching calendar found: ${options.calendar}`),
            );
          }

          prevSyncToken = getSyncToken({ calendar: options.calendar });
        } catch (syncErr) {
          return fail(syncErr);
        }

        getAllEvents(
          {
            auth,
            calendarId: calendar.id,
            syncToken: prevSyncToken,
          },
          (err, result) => {
            if (err) {
              return fail(err);
            }

            try {
              const { events, syncToken } = result;

              if (prevSyncToken && events.length === 0) {
                storeSyncToken({ calendar: options.calendar }, syncToken);
                debug("No changes");
                return resolve();
              }

              debug("API events\n", events);

              // full sync omits deleted events, so replace stored events instead of merging
              const prevEvents = prevSyncToken
                ? getStoredEvents({ calendar: options.calendar })
                : [];

              const finalEvents = chain(prevEvents)
                .map((e) => {
                  const matchingEvent = events.find((e2) => e2.id === e.id);

                  if (matchingEvent) {
                    debug("Updated event\n", matchingEvent);
                    return matchingEvent;
                  }

                  return e;
                })
                .concat(
                  events.filter((e) => {
                    // new
                    const matchingEvent = prevEvents.find(
                      (e2) => e2.id === e.id,
                    );

                    if (!matchingEvent) {
                      debug("New event\n", e);
                    }

                    return !matchingEvent;
                  }),
                )
                .filter((e) => e.status !== "cancelled")
                .value();

              const parsedEvents = chain(finalEvents)
                .map(parseEvent)
                .sortBy((e) => e.start)
                .value();

              storeEvents({ calendar: options.calendar }, finalEvents);
              storeParsedEvents({ calendar: options.calendar }, parsedEvents);
              storeSyncToken({ calendar: options.calendar }, syncToken);

              resolve();
            } catch (processErr) {
              fail(processErr);
            }
          },
        );
      });
    });
  });
};
