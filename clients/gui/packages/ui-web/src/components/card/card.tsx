import * as React from "react";

import { cn } from "../../lib/utils.js";

function Card({
  className,
  size = "default",
  ...props
}: React.ComponentProps<"div"> & { size?: "default" | "sm" }) {
  return (
    <div
      data-aui-group="card"
      data-aui-slot="card"
      data-slot="card"
      data-size={size}
      className={cn("aui-card", className)}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-group="card-header"
      data-aui-slot="card-header"
      data-slot="card-header"
      className={cn("aui-card-header", className)}
      {...props}
    />
  );
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="card-title"
      data-slot="card-title"
      className={cn("aui-card-title", className)}
      {...props}
    />
  );
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="card-description"
      data-slot="card-description"
      className={cn("aui-card-description", className)}
      {...props}
    />
  );
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="card-action"
      data-slot="card-action"
      className={cn("aui-card-action", className)}
      {...props}
    />
  );
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="card-content"
      data-slot="card-content"
      className={cn("aui-card-content", className)}
      {...props}
    />
  );
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="card-footer"
      data-slot="card-footer"
      className={cn("aui-card-footer", className)}
      {...props}
    />
  );
}

export { Card, CardHeader, CardFooter, CardTitle, CardAction, CardDescription, CardContent };
