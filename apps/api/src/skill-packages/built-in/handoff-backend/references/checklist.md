# Server checklist

- Which endpoint serves the request? What does omission mean for existing clients?
- Where does the schema define valid values? Which validation errors can callers distinguish?
- Does authorization cover rows, counts and pagination before results leave the server?
- Which server tests prove compatibility, invalid input handling and isolation across tenants?
