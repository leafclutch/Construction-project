import { useState, type FormEvent } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button, Field, FormError, Input } from '../components/ui'
import { APP_NAME } from '../lib/brand'
import { AuthLayout } from './AuthLayout'
import { useAuth } from './AuthProvider'

export function LoginPage() {
  const navigate = useNavigate()
  const { signIn } = useAuth()
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setBusy(true)
    setError(null)
    try {
      await signIn(String(form.get('email')).trim(), String(form.get('password')))
      navigate(from, { replace: true })
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  return (
    <AuthLayout
      title="Log in"
      subtitle="Your sites, bills and wages in one place."
      footer={`Forgot your password? Ask your firm owner to reset it. Owners can ask ${APP_NAME} support.`}
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Email">{(id) => <Input id={id} name="email" type="email" autoComplete="email" required />}</Field>
        <Field label="Password">
          {(id) => <Input id={id} name="password" type="password" autoComplete="current-password" required />}
        </Field>
        <FormError error={error} />
        <Button type="submit" busy={busy} className="w-full">
          Log in
        </Button>
      </form>
    </AuthLayout>
  )
}
