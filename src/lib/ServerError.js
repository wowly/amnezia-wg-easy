'use strict';

const { H3Error } = require('h3');

module.exports = class ServerError extends H3Error {

  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
    if (statusCode < 500) this.statusMessage = message;
  }

};
